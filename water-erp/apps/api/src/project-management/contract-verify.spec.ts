/**
 * 合同校验（spec docs/superpowers/specs/2026-12-22-contract-verify-design.md §2 后端、§5 边界、§6 测试）：
 *  - 完成闸：合同步骤标记完成前须已有 confirmed / manual-passed 结论（按轮键读）；历史导入归档路径不经闸；
 *  - 四个端点：发起校验（归属闸、取文失败 500 语义、模型不可用 503 不写结论、结论落库）、
 *    确认写入（前置 verified-pass、三字段同事务写入＋审计）、人工确认通过（理由校验＋审计）、读结论。
 * 取文链（双轨读＋解析）与模型调用都按私有方法打桩，只考察本层的判定与落库。
 * 合同履约（2026-12-25 Task 5b）：确认写入同一事务顺带建／补合同台账（正本登记成签署版文件、失败不阻塞、
 * 已有登记不覆盖）——双轨读原语整体桩掉，对象存储走 storage 替身。
 */
import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ProjectManagementService } from './project-management.service';
import { contractVerifyKey, type ContractVerifyRecord } from './contract-verify.util';
import { readAttachmentBuffer } from '../common/attachment-object-store';

// 只替身本文件走得到的 fs 函数（completeProject 归档文件后台生成会碰目录）；都按「成功」回 Promise，
// 不写真盘。取文链在用例里按方法打桩，不经 fs。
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
// 双轨读原语整体桩掉（真实现会探本地盘与对象存储）；签署版登记用例按需改回值
jest.mock('../common/attachment-object-store', () => ({
  readAttachmentBuffer: jest.fn(),
  writeAttachmentCopy: jest.fn(),
  removeAttachmentCopy: jest.fn(),
  removeAttachmentFiles: jest.fn(),
}));

type Internals = {
  ensureAttachmentLocal: (objectKey: string) => Promise<string | null>;
  extractFileText: (filePath: string, mimeType: string, fileName: string, maxChars?: number) => Promise<string>;
};
const internals = (service: ProjectManagementService) => service as unknown as Internals;

const PM = 'pm-01';
const USER = { sub: 'u-1', username: 'Swhi-CGZX-05', role: 'staff' };

/** 一份完整的结论（测试按需覆盖字段） */
function record(over: Partial<ContractVerifyRecord>): ContractVerifyRecord {
  return {
    status: 'verified-pass',
    round: 1,
    result: null,
    checks: { signedSealedOk: true, partyAOk: true, partyBOk: true },
    expected: { partyA: '甲公司', partyB: '乙公司' },
    masterAttachmentId: 'att-1',
    masterAttachmentName: '购销合同.pdf',
    verifiedAt: '2026-12-22T00:00:00.000Z',
    verifiedBy: 'u-1',
    verifiedByName: '张三',
    // 2026-12-25 履约拆分两键（本文件不考察拆分；默认「无履约内容」）
    performanceNodes: [],
    performanceSplit: 'none',
    ...over,
  };
}

/** 每次调用都给一套全新的 prisma 与模型替身。结论存在内存 Map 里：findUnique/upsert 都按键走它 */
function makeService(opts: { llm?: unknown; storage?: Record<string, jest.Mock> } = {}) {
  const verdicts = new Map<string, string>();
  const storage: Record<string, jest.Mock> = opts.storage ?? {
    upload: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const prisma: Record<string, any> = {
    systemConfig: {
      findUnique: jest.fn(async ({ where }: { where: { key: string } }) =>
        verdicts.has(where.key) ? { key: where.key, value: verdicts.get(where.key) } : null),
      upsert: jest.fn(async ({ where, create }: { where: { key: string }; create: { value: string } }) => {
        verdicts.set(where.key, create.value);
        return {};
      }),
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
    // 正本附件默认在（属本项目）：确认写入据此登记签署版；发起校验的用例逐个覆盖回值
    attachment: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'att-1', fileName: '购销合同.pdf', objectKey: 'project-management/x.pdf', mimeType: 'application/pdf', projectManagementItemId: PM,
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    user: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    bidProject: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0) },
    // 合同台账（2026-12-25 合同履约）：确认写入按项目管理项找未终止合同、没有就建；编号查重走 findUnique
    contract: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'ct-new', ...data })),
      update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'ct-1', ...data })),
    },
    fileAsset: {
      create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'fa-signed', ...data })),
      // 签署版登记前按对象键查重（键按「项目＋正本」确定）：默认没登记过
      findUnique: jest.fn().mockResolvedValue(null),
      delete: jest.fn(),
    },
    bidSupplier: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    department: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'dept-1', name: '采购中心' }),
    },
    project: { create: jest.fn().mockResolvedValue({ id: 'project-01' }) },
    procurementRound: { create: jest.fn().mockResolvedValue({ id: 'round-01' }), findUnique: jest.fn().mockResolvedValue(null) },
    invitationRsvp: { findMany: jest.fn().mockResolvedValue([]) },
    bidExpert: { findMany: jest.fn().mockResolvedValue([]) },
    // 合同履约完成闸（2026-12-25）会读项目关联合同：findMany 默认「没有合同」= 不卡（完成闸用例另有覆盖）
    // 事务替身：回调抛错时把结论表恢复到事务前的样子（模拟回滚——确认写入的「字段＋结论＋审计」要么都成要么都不成）
    $transaction: jest.fn(async (arg: unknown) => {
      if (typeof arg !== 'function') return Promise.resolve(arg);
      const snapshot = new Map(verdicts);
      try {
        return await (arg as (tx: unknown) => unknown)(prisma);
      } catch (e) {
        verdicts.clear();
        for (const [k, v] of snapshot) verdicts.set(k, v);
        throw e;
      }
    }),
  };
  const chatJson = jest.fn();
  const llm = opts.llm ?? { chatJson };
  const archiveScope = { checkStageGate: jest.fn().mockResolvedValue([]) };
  const archiveFlow = {
    onTerminalAttachmentUploaded: jest.fn().mockResolvedValue(undefined),
    onTerminalAttachmentRemoved: jest.fn().mockResolvedValue(undefined),
    resolveArchiveTodo: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ProjectManagementService(
    prisma as never,
    {} as never, // gbCode
    { analyzeProjectDetail: jest.fn().mockResolvedValue({ summary: {}, fileAnalyses: [] }) } as never, // aiService
    llm as never,
    { detectSeals: jest.fn().mockResolvedValue(null) } as never, // ocr（第 5 位必选，df6127cfa 挪入必选区；红戳检测本文件不触达）
    { parse: jest.fn().mockResolvedValue(''), parseWithOcr: jest.fn().mockResolvedValue('') } as never, // documentParser
    storage as never, // storage（签署版登记的上传／回滚清理）
    archiveScope as never,
    archiveFlow as never,
    {} as never, // stageCompliance
    { resolveActionable: jest.fn().mockResolvedValue({ count: 0 }) } as never, // notificationService
    { assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } as never,
    {} as never, // companyScope
    {} as never, // aiFieldExtract（2026-12-29 统一字段提取；本文件的用例不触达）
  );
  const setVerdict = (round: number, over: Partial<ContractVerifyRecord> | string) => {
    verdicts.set(contractVerifyKey(PM, round), typeof over === 'string' ? over : JSON.stringify(record({ round, ...over })));
  };
  const verdictUpserts = () => prisma.systemConfig.upsert.mock.calls.map(([a]: any[]) => a) as Array<{ where: { key: string }; create: { key: string; value: string } }>;
  return { service, prisma, chatJson, archiveScope, setVerdict, verdicts, verdictUpserts, storage };
}

/** 正本文件字节（签署版登记默认读得到；缺失／出错的用例另改回值） */
const MASTER_PDF = Buffer.from('%PDF-1.4 合同正本字节');

beforeEach(() => {
  // 只静音 Logger.log：沿途的正常日志不刷进测试输出；warn / error 保留
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  (readAttachmentBuffer as jest.Mock).mockResolvedValue(MASTER_PDF);
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** 取被拒的原因：没被拒（promise 兑现）直接判用例失败 */
type HttpErr = { getStatus: () => number; response: Record<string, any> };
const err = async (p: Promise<unknown>): Promise<HttpErr> =>
  p.then(
    () => {
      throw new Error('期望被拒绝，实际兑现了');
    },
    (e: unknown) => e as HttpErr,
  );

describe('updateStage 合同校验完成闸（spec §2.2）', () => {
  const completing = { status: 'COMPLETED' } as never;
  const armContractStage = (prisma: Record<string, any>, over: Record<string, unknown> = {}) => {
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: PM, status: 'ACTIVE', currentStage: 'CONTRACT', currentRound: 1, procurementMethod: '谈判采购', stages: [], ...over,
    });
    prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-c', stageKey: 'CONTRACT', stageOrder: 8, round: 1 });
  };

  it('没有结论 → 409 CONTRACT_VERIFY_REQUIRED，文案指路「合同校验」，阶段不写', async () => {
    const { service, prisma } = makeService();
    armContractStage(prisma);
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.getStatus()).toBe(409);
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
    expect(e.response.error).toContain('合同校验');
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
    // 读的是当前轮的键
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: contractVerifyKey(PM, 1) } });
  });

  it('校验未通过（verified-fail）→ 409，文案点明未通过', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1, { status: 'verified-fail', checks: { signedSealedOk: false, partyAOk: true, partyBOk: true } });
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
    expect(e.response.error).toContain('未通过');
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });

  it('判定通过但尚未确认写入（verified-pass）→ 仍 409', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1, { status: 'verified-pass' });
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });

  it('已确认写入（confirmed）→ 放行并置完成', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1, { status: 'confirmed' });
    await expect(service.updateStage(PM, 'CONTRACT', completing)).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(prisma.projectManagementStage.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'st-c' }, data: expect.objectContaining({ status: 'COMPLETED' }) }),
    );
  });

  it('人工确认通过（manual-passed）→ 放行', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1, { status: 'manual-passed', result: null, checks: null, manualPassReason: '模型误判，已人工核对原件' });
    await expect(service.updateStage(PM, 'CONTRACT', completing)).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('结论按轮读：dto.round=2 读第 2 轮的键（流标重采后新轮须重新校验）', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma, { currentRound: 2 });
    setVerdict(1, { status: 'confirmed', round: 1 }); // 旧轮已确认
    const e = await err(service.updateStage(PM, 'CONTRACT', { status: 'COMPLETED', round: 2 } as never));
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: contractVerifyKey(PM, 2) } });
  });

  it('回退为进行中不过闸；其他阶段不读结论', async () => {
    const a = makeService();
    armContractStage(a.prisma);
    await a.service.updateStage(PM, 'CONTRACT', { status: 'IN_PROGRESS' } as never);
    expect(a.prisma.systemConfig.findUnique).not.toHaveBeenCalledWith({ where: { key: contractVerifyKey(PM, 1) } });

    const b = makeService();
    b.prisma.projectManagementItem.findUnique.mockResolvedValue({ id: PM, status: 'ACTIVE', currentStage: 'TENDER_DOCUMENT', currentRound: 1, procurementMethod: '谈判采购', stages: [] });
    b.prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-td', stageKey: 'TENDER_DOCUMENT', stageOrder: 3, round: 1, officialTenderAttachmentId: 'att-official' });
    await b.service.updateStage(PM, 'TENDER_DOCUMENT', completing);
    expect(b.prisma.systemConfig.findUnique).not.toHaveBeenCalledWith({ where: { key: contractVerifyKey(PM, 1) } });
  });

  it('结论载荷损坏 → 按无结论拦（不放行）', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1, '{not json');
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
  });

  it('读结论时数据库出错原样上抛（不吞成「没有结论」误报，也不放行）', async () => {
    const { service, prisma } = makeService();
    armContractStage(prisma);
    prisma.systemConfig.findUnique.mockRejectedValue(new Error('connection lost'));
    await expect(service.updateStage(PM, 'CONTRACT', completing)).rejects.toThrow('connection lost');
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });

  it('归档材料闸在前：缺件先报 ARCHIVE_GATE_MISSING，还没轮到读结论', async () => {
    const { service, prisma, archiveScope } = makeService();
    armContractStage(prisma);
    archiveScope.checkStageGate.mockResolvedValueOnce(['合同']);
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.response.code).toBe('ARCHIVE_GATE_MISSING');
    expect(prisma.systemConfig.findUnique).not.toHaveBeenCalledWith({ where: { key: contractVerifyKey(PM, 1) } });
  });

  it('归档豁免（waiveArchiveGate）不带过合同校验闸：豁免了材料缺口仍要结论', async () => {
    const { service, prisma, archiveScope } = makeService();
    armContractStage(prisma);
    archiveScope.checkStageGate.mockResolvedValueOnce(['合同']);
    const e = await err(service.updateStage(PM, 'CONTRACT', { status: 'COMPLETED', waiveArchiveGate: true, note: '框架协议无单件合同' } as never));
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
  });
});

describe('completeProject 历史导入路径（allowIncomplete＋importedAt）不受合同校验闸约束', () => {
  it('无结论也能归档，且全程不读合同校验结论', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: PM, title: '2024年历史项目', requesterDepartment: '采购中心', procurementMethod: '谈判采购',
      procurementCategory: '服务', budgetAmount: 100000, currentStage: 'AWARD_DECISION', status: 'ACTIVE',
      importedAt: new Date('2026-11-30T08:00:00Z'), contractAmount: null, stages: [],
    });
    prisma.projectManagementStage.findMany.mockResolvedValue([{ stageKey: 'CONTRACT', status: 'NOT_STARTED', attachments: [] }]);
    prisma.projectManagementItem.update.mockResolvedValue({ id: PM, status: 'ARCHIVED' });
    await expect(
      service.completeProject(PM, { confirmedCompleted: true, allowIncomplete: true, procurementDate: '2024-05-10' } as never, 'u-1'),
    ).resolves.toMatchObject({ status: 'ARCHIVED' });
    // 归档即全流程终结：未完成的合同步骤随归档收口，不经 updateStage 的合同校验闸
    expect(prisma.projectManagementStage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) }),
    );
    const keys = (prisma.systemConfig.findUnique.mock.calls as Array<[{ where: { key: string } }]>).map(([a]) => a.where.key);
    expect(keys).not.toContain(contractVerifyKey(PM, 1));
  });
});

describe('getContractVerify 读结论', () => {
  it('回当前轮结论；没有回 null', async () => {
    const { service, prisma, setVerdict } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ currentRound: 3 });
    setVerdict(3, { status: 'manual-passed', round: 3 });
    await expect(service.getContractVerify(PM)).resolves.toMatchObject({ status: 'manual-passed', round: 3 });
    expect(prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: contractVerifyKey(PM, 3) } });

    prisma.projectManagementItem.findUnique.mockResolvedValue({ currentRound: 4 });
    await expect(service.getContractVerify(PM)).resolves.toBeNull();
  });

  it('项目不存在 → 404', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    await expect(service.getContractVerify(PM)).rejects.toMatchObject({ status: 404 });
  });
});

describe('verifyContract 发起校验', () => {
  // 首部 7000「头」＋中段 6000「中」＋尾部 5000「尾」：送模型的是首部 7000 ＋ 尾部 5000，中段不进提示词
  const LONG_TEXT = `${'头'.repeat(7_000)}${'中'.repeat(6_000)}${'尾'.repeat(5_000)}`;
  const AI_PASS = {
    signedSealed: true,
    signedSealedEvidence: '落款处有甲乙双方公章及签署日期',
    partyA: '四川省水利发展集团有限公司（集团本部）',
    partyB: '四川水发建设有限公司',
    contractNumber: 'E202604062',
    contractAmount: 123456.78,
    paymentPerformance: '预付款 30%\n到货款 60%\n质保金 10%',
    contractSignDate: '2026年4月2日',
  };
  const CONTRACT_STAGE = { stageKey: 'CONTRACT', round: 1 };
  const armHappy = (svc: ReturnType<typeof makeService>, over: Record<string, unknown> = {}) => {
    svc.prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: PM, status: 'ACTIVE', currentRound: 1, companyName: '四川省水利发展集团有限公司', awardedSupplier: '四川水发建设有限公司', stages: [],
    });
    svc.prisma.attachment.findUnique.mockResolvedValue({
      id: 'att-1', fileName: '购销合同.pdf', objectKey: 'project-management/x.pdf', mimeType: 'application/pdf',
      projectManagementItemId: PM, projectManagementStage: CONTRACT_STAGE, ...over,
    });
    jest.spyOn(internals(svc.service), 'ensureAttachmentLocal').mockResolvedValue('/tmp/x.pdf');
    jest.spyOn(internals(svc.service), 'extractFileText').mockResolvedValue(LONG_TEXT);
    svc.chatJson.mockResolvedValue(AI_PASS);
  };

  it('三项全过 → verified-pass 落当前轮键；期望值对照、正本、操作人齐全；不写基本信息', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.user.findUnique.mockResolvedValue({ displayName: '张三', username: 'Swhi-CGZX-05' });
    const r = await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(r).toMatchObject({
      status: 'verified-pass',
      round: 1,
      checks: { signedSealedOk: true, partyAOk: true, partyBOk: true },
      expected: { partyA: '四川省水利发展集团有限公司', partyB: '四川水发建设有限公司' },
      masterAttachmentId: 'att-1',
      masterAttachmentName: '购销合同.pdf',
      verifiedBy: 'u-1',
      verifiedByName: '张三',
      result: { contractNumber: 'E202604062', contractAmount: 123456.78, paymentPerformance: AI_PASS.paymentPerformance, contractSignDate: '2026-04-02' },
    });
    const [up] = svc.verdictUpserts();
    expect(up.where.key).toBe(contractVerifyKey(PM, 1));
    expect(JSON.parse(up.create.value)).toMatchObject({ status: 'verified-pass', round: 1, result: { contractSignDate: '2026-04-02' } });
    expect(svc.prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(svc.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('模型调用：temperature 0.1、60 秒、重试 1 次；长文本送「首部＋尾部」——落款签章在文末，不能只送开头', async () => {
    const svc = makeService();
    armHappy(svc);
    await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    const [system, userPrompt, temperature, , , options] = svc.chatJson.mock.calls[0];
    expect(temperature).toBe(0.1);
    expect(options).toEqual({ timeoutMs: 60_000, retries: 1 });
    expect(system).toContain('合同');
    expect(userPrompt).toContain('中间内容省略');
    // 签订时间（2026-12-22）：要求归一 YYYY-MM-DD、识别错字按上下文纠正、纠不了填 null——与输出形状里的字段同在
    expect(userPrompt).toContain('- contractSignDate：合同签订时间');
    expect(userPrompt).toContain('归一为 YYYY-MM-DD');
    expect(userPrompt).toContain('纠正不了的填 null');
    expect(userPrompt).toContain('"contractSignDate": "YYYY-MM-DD或null"');
    expect(userPrompt).toContain('头'.repeat(100));
    expect(userPrompt).toContain('尾'.repeat(100));
    expect(userPrompt).not.toContain('中'.repeat(100));
    // 取文放宽截长到 60000（既有提取段默认 8000 会把落款切掉）
    expect(internals(svc.service).extractFileText).toHaveBeenCalledWith('/tmp/x.pdf', 'application/pdf', '购销合同.pdf', 60_000);
  });

  it('短文本整篇送模型，不加省略标记', async () => {
    const svc = makeService();
    armHappy(svc);
    (internals(svc.service).extractFileText as jest.Mock).mockResolvedValue('短合同'.repeat(30));
    await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(svc.chatJson.mock.calls[0][1]).not.toContain('中间内容省略');
  });

  it('任一项不符 → verified-fail（乙方对不上中标人）', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.chatJson.mockResolvedValue({ ...AI_PASS, partyB: '四川水发设计有限公司' });
    const r = await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(r.status).toBe('verified-fail');
    expect(r.checks).toEqual({ signedSealedOk: true, partyAOk: true, partyBOk: false });
  });

  it('签订时间是识别乱码（模型没纠出来，原样回了「7ob年4月2日」）→ 结论里落 null，脏串不进结论、更不进基本信息', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.chatJson.mockResolvedValue({ ...AI_PASS, contractSignDate: '7ob年4月2日' });
    const r = await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(r.result?.contractSignDate).toBeNull();
    const [up] = svc.verdictUpserts();
    expect(JSON.parse(up.create.value).result.contractSignDate).toBeNull();
  });

  it('项目未登记中标人 → 乙方核对无从做起，按不过处理（走人工确认）', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.projectManagementItem.findUnique.mockResolvedValue({ id: PM, status: 'ACTIVE', currentRound: 1, companyName: '甲公司', awardedSupplier: null });
    const r = await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(r.checks?.partyBOk).toBe(false);
    expect(r.status).toBe('verified-fail');
  });

  it('附件不存在 → 404 ATTACHMENT_NOT_FOUND；不取文不调模型', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.attachment.findUnique.mockResolvedValue(null);
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-x' }, USER));
    expect(e.response.code).toBe('ATTACHMENT_NOT_FOUND');
    expect(svc.chatJson).not.toHaveBeenCalled();
  });

  it('附件属别的项目 → 400 ATTACHMENT_NOT_IN_PROJECT', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-1', fileName: 'x.pdf', objectKey: 'k', mimeType: 'application/pdf', projectManagementItemId: 'pm-other', projectManagementStage: CONTRACT_STAGE });
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.response.code).toBe('ATTACHMENT_NOT_IN_PROJECT');
  });

  it('附件不在「合同」步骤（定标步骤的中标通知书）→ 400 ATTACHMENT_NOT_IN_CONTRACT_STAGE', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-1', fileName: '中标通知书.pdf', objectKey: 'k', mimeType: 'application/pdf', projectManagementItemId: PM, projectManagementStage: { stageKey: 'AWARD_DECISION', round: 1 } });
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.response.code).toBe('ATTACHMENT_NOT_IN_CONTRACT_STAGE');
    expect(e.response.error).toContain('合同');
  });

  it('附件挂旧轮合同步骤（已流标重采）→ 400，不接受旧轮正本', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-1', fileName: 'x.pdf', objectKey: 'k', mimeType: 'application/pdf', projectManagementItemId: PM, projectManagementStage: { stageKey: 'CONTRACT', round: 1 } });
    svc.prisma.projectManagementItem.findUnique.mockResolvedValue({ id: PM, status: 'ACTIVE', currentRound: 2, companyName: '甲公司', awardedSupplier: '乙公司' });
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.response.code).toBe('ATTACHMENT_NOT_IN_CONTRACT_STAGE');
  });

  it('正本读不出文本 → 500 语义「文件解析失败，请确认上传的是合同文件」；不调模型、不写结论', async () => {
    const svc = makeService();
    armHappy(svc);
    (internals(svc.service).extractFileText as jest.Mock).mockResolvedValue('   ');
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.getStatus()).toBe(500);
    expect(e.response.code).toBe('CONTRACT_TEXT_UNREADABLE');
    expect(e.response.error).toBe('文件解析失败，请确认上传的是合同文件');
    expect(svc.chatJson).not.toHaveBeenCalled();
    expect(svc.prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('正本文件本地与对象存储都缺 → 404 ATTACHMENT_FILE_MISSING', async () => {
    const svc = makeService();
    armHappy(svc);
    (internals(svc.service).ensureAttachmentLocal as jest.Mock).mockResolvedValue(null);
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.response.code).toBe('ATTACHMENT_FILE_MISSING');
    expect(svc.chatJson).not.toHaveBeenCalled();
  });

  it('模型不可用/超时 → 503 CONTRACT_VERIFY_LLM_UNAVAILABLE，可重试，不写结论', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.chatJson.mockRejectedValue(new Error('DeepSeek LLM request timed out after 60000ms'));
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.getStatus()).toBe(503);
    expect(e.response.code).toBe('CONTRACT_VERIFY_LLM_UNAVAILABLE');
    // 原始技术报错只进日志，不到用户眼前
    expect(e.response.error).not.toContain('DeepSeek');
    expect(e.response.error).toContain('稍后重试');
    expect(svc.prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('履约拆分那次调用失败（第二次 chatJson 抛错）→ 只降级 performanceSplit=failed：三项判定照常落结论，提案为空', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.chatJson
      .mockResolvedValueOnce(AI_PASS)
      .mockRejectedValueOnce(new Error('DeepSeek LLM request timed out after 60000ms'));
    const r = await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(svc.chatJson).toHaveBeenCalledTimes(2);
    expect(r.status).toBe('verified-pass');
    expect(r.checks).toEqual({ signedSealedOk: true, partyAOk: true, partyBOk: true });
    expect(r.performanceSplit).toBe('failed');
    expect(r.performanceNodes).toEqual([]);
    // 结论照常落库（拆分失败不拖垮校验），两键随结论写入
    const [up] = svc.verdictUpserts();
    expect(up.where.key).toBe(contractVerifyKey(PM, 1));
    expect(JSON.parse(up.create.value)).toMatchObject({ status: 'verified-pass', performanceSplit: 'failed', performanceNodes: [] });
  });

  it('模型输出不是对象 → 503 CONTRACT_VERIFY_LLM_INVALID_OUTPUT，不写结论', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.chatJson.mockResolvedValue('是');
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.getStatus()).toBe(503);
    expect(e.response.code).toBe('CONTRACT_VERIFY_LLM_INVALID_OUTPUT');
    expect(svc.prisma.systemConfig.upsert).not.toHaveBeenCalled();
  });

  it('重新校验覆盖旧结论（confirmed 回 verified-*，须重新确认）', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.setVerdict(1, { status: 'confirmed', confirmedAt: '2026-12-22T01:00:00.000Z', confirmedFields: ['contractNumber'] });
    const r = await svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER);
    expect(r.status).toBe('verified-pass');
    expect(r).not.toHaveProperty('confirmedFields');
    expect(JSON.parse(svc.verdictUpserts()[0].create.value).status).toBe('verified-pass');
  });

  it('项目已归档 → 409 PMI_NOT_ACTIVE，不调模型', async () => {
    const svc = makeService();
    armHappy(svc);
    svc.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ARCHIVED' });
    const e = await err(svc.service.verifyContract(PM, { masterAttachmentId: 'att-1' }, USER));
    expect(e.response.code).toBe('PMI_NOT_ACTIVE');
    expect(svc.chatJson).not.toHaveBeenCalled();
  });
});

describe('confirmContractVerify 确认写入', () => {
  it('没有结论 → 409 CONTRACT_VERIFY_NOT_PASSED，不写', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    const e = await err(service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER));
    expect(e.response.code).toBe('CONTRACT_VERIFY_NOT_PASSED');
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('校验未通过 / 人工确认通过（非 verified-pass）都不能确认写入', async () => {
    const a = makeService();
    a.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    a.setVerdict(1, { status: 'verified-fail' });
    expect((await err(a.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER))).response.code).toBe('CONTRACT_VERIFY_NOT_PASSED');

    const b = makeService();
    b.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    b.setVerdict(1, { status: 'manual-passed' });
    expect((await err(b.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER))).response.code).toBe('CONTRACT_VERIFY_NOT_PASSED');
  });

  it('verified-pass → 三字段写入＋结论置 confirmed＋审计，同一事务', async () => {
    const { service, prisma, setVerdict } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    prisma.user.findUnique.mockResolvedValue({ displayName: '张三', username: 'Swhi-CGZX-05' });
    setVerdict(1, { status: 'verified-pass' });
    const r = await service.confirmContractVerify(
      PM,
      { contractNumber: ' E202604062 ', contractAmount: 123456.78, paymentPerformance: '预付款 30%' },
      USER,
    );
    expect(r).toMatchObject({ status: 'confirmed', confirmedBy: 'u-1', confirmedByName: '张三', confirmedFields: ['contractNumber', 'contractAmount', 'paymentPerformance'] });
    expect(r.confirmedAt).toEqual(expect.any(String));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: PM },
      data: { contractNumber: 'E202604062', contractAmount: 123456.78, paymentPerformance: '预付款 30%' },
    });
    const [up] = (() => { const m = (prisma.systemConfig.upsert.mock.calls as Array<[{ where: { key: string }; create: { value: string } }]>); return m.map(([a]) => a); })();
    expect(up.where.key).toBe(contractVerifyKey(PM, 1));
    expect(JSON.parse(up.create.value)).toMatchObject({ status: 'confirmed', confirmedFields: ['contractNumber', 'contractAmount', 'paymentPerformance'] });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u-1',
        action: 'CONTRACT_VERIFY_CONFIRM',
        resourceType: 'ProjectManagementItem',
        resourceId: PM,
        details: expect.objectContaining({ round: 1, fields: { contractNumber: 'E202604062', contractAmount: 123456.78, paymentPerformance: '预付款 30%' }, operatorName: '张三' }),
      }),
    });
  });

  it('只写传了且非空的字段；一个都没传 → 基本信息不动，结论仍置 confirmed 并审计；文本域回传的数字串也认', async () => {
    const { service, prisma, setVerdict } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    setVerdict(1, { status: 'verified-pass' });
    const r = await service.confirmContractVerify(PM, { contractNumber: '', contractAmount: null, paymentPerformance: '   ' } as never, USER);
    expect(r).toMatchObject({ status: 'confirmed', confirmedFields: [] });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);

    const b = makeService();
    b.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    b.setVerdict(1, { status: 'verified-pass' });
    await b.service.confirmContractVerify(PM, { contractAmount: '100.5' as never }, USER);
    expect(b.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: PM }, data: { contractAmount: 100.5 } });
  });

  it('签订时间随确认写入（2026-12-22）：库里的值是北京零点 Date、审计与 confirmedFields 里是 YYYY-MM-DD 原文；不传就不动这一列', async () => {
    const { service, prisma, setVerdict } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    setVerdict(1, { status: 'verified-pass' });
    const r = await service.confirmContractVerify(
      PM,
      { contractNumber: 'E202604062', contractSignDate: '2026-04-02' },
      USER,
    );
    expect(r.confirmedFields).toEqual(['contractNumber', 'contractSignDate']);
    // DateTime 列：2026-04-02 按北京零点落（= 2026-04-01T16:00:00Z），不能是裸 '2026-04-02' 字符串（Prisma 会按 UTC 午夜落、差 8 小时）
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: PM },
      data: { contractNumber: 'E202604062', contractSignDate: new Date('2026-04-01T16:00:00.000Z') },
    });
    const written = (prisma.projectManagementItem.update.mock.calls[0] as any[])[0].data.contractSignDate;
    expect(written).toBeInstanceOf(Date);
    // 审计留痕与结论里的字段是可序列化的控件原文
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'CONTRACT_VERIFY_CONFIRM',
        details: expect.objectContaining({ fields: { contractNumber: 'E202604062', contractSignDate: '2026-04-02' } }),
      }),
    });
    const up = prisma.systemConfig.upsert.mock.calls[0][0];
    expect(JSON.parse(up.create.value)).toMatchObject({ status: 'confirmed', confirmedFields: ['contractNumber', 'contractSignDate'] });

    // 没传签订时间：写库 data 里没有这个键（不清、不动）
    const b = makeService();
    b.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    b.setVerdict(1, { status: 'verified-pass' });
    await b.service.confirmContractVerify(PM, { contractSignDate: '' as never }, USER);
    expect(b.prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('审计或写入任一步失败 → 整笔回滚（同一事务），不留下「字段写了、结论没置」', async () => {
    const { service, prisma, setVerdict } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    setVerdict(1, { status: 'verified-pass' });
    prisma.auditLog.create.mockRejectedValue(new Error('audit down'));
    await expect(service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).rejects.toThrow('audit down');
    // 结论仍是 verified-pass（内存 Map 里没被改成 confirmed）
    await expect(service.getContractVerify(PM)).resolves.toMatchObject({ status: 'verified-pass' });
  });

  /* ── 合同台账（2026-12-25 合同履约 Task 5b）：确认写入同一事务顺带建／补合同，正本登记成签署版 ── */

  /** 建合同要的项目快照：项目编号、公司、中标人（默认 findUnique 只回状态与轮次）＋本轮 verified-pass 结论 */
  const armConfirmWithContract = (
    svc: ReturnType<typeof makeService>,
    over: Record<string, unknown> = {},
    verdict: Partial<ContractVerifyRecord> = {},
  ) => {
    svc.prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE', currentRound: 1,
      projectCode: 'SWHI-TP-2026122501', companyId: 'co-1', companyName: '四川省水利发展集团有限公司', awardedSupplier: '四川水发建设有限公司',
      ...over,
    });
    svc.setVerdict(1, { status: 'verified-pass', ...verdict });
  };
  const createdContractData = (prisma: Record<string, any>) => prisma.contract.create.mock.calls[0][0].data;

  it('没有合同 → 同一事务建一份：已签署、签订时间/金额取确认字段、供应商=中标人、编号=确认的合同编号、公司快照、挂项目管理项与当前轮投标项目；正本登记成签署版文件（键 contract-signed/<项目>-<正本>.pdf，类目 contract_document，与合同同事务）', async () => {
    const svc = makeService();
    armConfirmWithContract(svc);
    svc.prisma.bidProject.findFirst.mockResolvedValue({ id: 'bp-r1' });
    svc.prisma.bidSupplier.findFirst.mockResolvedValue({ supplierId: 'sup-1' });
    svc.prisma.user.findUnique.mockResolvedValue({ displayName: '张三', username: 'Swhi-CGZX-05' });
    const r = await svc.service.confirmContractVerify(
      PM,
      { contractNumber: 'E202604062', contractAmount: 123456.78, contractSignDate: '2026-04-02' },
      USER,
    );
    expect(r.status).toBe('confirmed');
    // 对象键按「项目＋正本附件」确定；登记前先按键查重（没有才读正本字节、上传）
    expect(svc.prisma.fileAsset.findUnique).toHaveBeenCalledWith({
      where: { key: 'contract-signed/pm-01-att-1.pdf' }, select: { id: true },
    });
    expect(readAttachmentBuffer).toHaveBeenCalledWith('project-management/x.pdf');
    const [uploadKey, uploadedBuffer, mime] = svc.storage.upload.mock.calls[0];
    expect(uploadKey).toBe('contract-signed/pm-01-att-1.pdf');
    expect(uploadedBuffer).toEqual(MASTER_PDF);
    expect(mime).toBe('application/pdf');
    // 文件记录与合同、字段、结论、审计同一事务
    expect(svc.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(svc.prisma.fileAsset.create).toHaveBeenCalledWith({
      data: {
        key: uploadKey, originalName: '购销合同.pdf', mimeType: 'application/pdf', size: MASTER_PDF.length,
        sha256: createHash('sha256').update(MASTER_PDF).digest('hex'), category: 'contract_document', uploaderId: 'u-1',
      },
    });
    expect(svc.prisma.contract.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectManagementItemId: PM, status: { not: 'terminated' } },
    }));
    expect(svc.prisma.bidSupplier.findFirst).toHaveBeenCalledWith({
      where: { projectId: 'bp-r1', supplier: { name: '四川水发建设有限公司' } },
      select: { supplierId: true },
    });
    expect(svc.prisma.contract.create).toHaveBeenCalledWith({
      data: {
        contractCode: 'E202604062',
        projectId: 'bp-r1',
        projectCode: 'SWHI-TP-2026122501',
        projectManagementItemId: PM,
        supplierId: 'sup-1',
        supplierName: '四川水发建设有限公司',
        contractType: 'standard',
        status: 'signed',
        // 签订时间与基本信息同一口径：北京零点 Date
        signedAt: new Date('2026-04-01T16:00:00.000Z'),
        amount: 123456.78,
        companyId: 'co-1',
        companyName: '四川省水利发展集团有限公司',
        signedAssetId: 'fa-signed',
      },
      select: { id: true },
    });
    // 基本信息四字段与结论照常写入；审计带合同 id 与「新建」标记
    expect(svc.prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: PM },
      data: { contractNumber: 'E202604062', contractAmount: 123456.78, contractSignDate: new Date('2026-04-01T16:00:00.000Z') },
    });
    expect(svc.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ details: expect.objectContaining({ contractId: 'ct-new', contractCreated: true }) }),
    });
  });

  it('已有未终止合同 → 只补缺：状态推到已签署、空着的签订时间/投标项目关联/签署版补上；已有的编号、供应商、金额、公司快照不覆盖', async () => {
    const svc = makeService();
    armConfirmWithContract(svc);
    svc.prisma.bidProject.findFirst.mockResolvedValue({ id: 'bp-r1' });
    svc.prisma.contract.findFirst.mockResolvedValue({
      id: 'ct-1', status: 'approved_for_signing', contractCode: 'HT-OLD', supplierName: '四川水发建设有限公司（人工维护）', amount: 999,
      signedAt: null, signedAssetId: null, companyId: 'co-1', companyName: '甲公司', projectId: null,
    });
    await expect(svc.service.confirmContractVerify(PM, { contractNumber: 'E1', contractAmount: 1, contractSignDate: '2026-04-02' }, USER))
      .resolves.toMatchObject({ status: 'confirmed' });
    expect(svc.prisma.contract.create).not.toHaveBeenCalled();
    // 编号查重只在新建时做
    expect(svc.prisma.contract.findUnique).not.toHaveBeenCalled();
    expect(svc.prisma.contract.update).toHaveBeenCalledWith({
      where: { id: 'ct-1' },
      data: { status: 'signed', signedAt: new Date('2026-04-01T16:00:00.000Z'), projectId: 'bp-r1', signedAssetId: 'fa-signed' },
    });
    expect(svc.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ details: expect.objectContaining({ contractId: 'ct-1', contractCreated: false }) }),
    });
  });

  /** 一份字段齐全的既有合同（签署版已指向 fa-old） */
  const existingSignedContract = (signedAssetId: string | null = 'fa-old') => ({
    id: 'ct-1', status: 'signed', contractCode: 'HT-OLD', supplierName: '四川水发建设有限公司', amount: 1,
    signedAt: new Date('2026-04-01T16:00:00.000Z'), signedAssetId, companyId: 'co-1', companyName: '四川省水利发展集团有限公司', projectId: 'bp-r1',
  });

  it('幂等：同一份正本登记过（该键已有文件记录、合同已指着它）→ 复用、不读不上传不新建、合同行不动；确认写入照常', async () => {
    const svc = makeService();
    armConfirmWithContract(svc);
    svc.prisma.contract.findFirst.mockResolvedValue(existingSignedContract());
    svc.prisma.fileAsset.findUnique.mockResolvedValue({ id: 'fa-old' });
    const callsBefore = (readAttachmentBuffer as jest.Mock).mock.calls.length;
    await expect(svc.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).resolves.toMatchObject({ status: 'confirmed' });
    expect((readAttachmentBuffer as jest.Mock).mock.calls.length).toBe(callsBefore);
    expect(svc.storage.upload).not.toHaveBeenCalled();
    expect(svc.prisma.fileAsset.create).not.toHaveBeenCalled();
    expect(svc.prisma.contract.update).not.toHaveBeenCalled();
    expect(svc.prisma.contract.create).not.toHaveBeenCalled();
    expect(svc.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ details: expect.objectContaining({ contractId: 'ct-1', contractCreated: false }) }),
    });
  });

  it('换了正本重新校验再确认（修复轮 1）：登记新件（键带新正本 id）、合同改指新件；旧件的文件记录与对象都不删（留档）', async () => {
    const svc = makeService();
    armConfirmWithContract(svc);
    // 既有合同已指向旧正本 att-1 的登记 fa-old；这次结论的正本是修正后的 att-2
    svc.prisma.contract.findFirst.mockResolvedValue(existingSignedContract());
    svc.setVerdict(1, { status: 'verified-pass', masterAttachmentId: 'att-2', masterAttachmentName: '购销合同（修正）.pdf' });
    svc.prisma.attachment.findUnique.mockResolvedValue({
      fileName: '购销合同（修正）.pdf', objectKey: 'project-management/y.pdf', mimeType: 'application/pdf', projectManagementItemId: PM,
    });
    await expect(svc.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).resolves.toMatchObject({ status: 'confirmed' });
    // 查重：新正本的键没登记过 → 读新正本、上传到带 att-2 的键
    expect(svc.prisma.fileAsset.findUnique).toHaveBeenCalledWith({
      where: { key: 'contract-signed/pm-01-att-2.pdf' }, select: { id: true },
    });
    expect(readAttachmentBuffer).toHaveBeenCalledWith('project-management/y.pdf');
    expect(svc.storage.upload).toHaveBeenCalledWith('contract-signed/pm-01-att-2.pdf', MASTER_PDF, 'application/pdf');
    expect(svc.prisma.fileAsset.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: 'contract-signed/pm-01-att-2.pdf', originalName: '购销合同（修正）.pdf' }),
    });
    // 合同只改指向；其余字段齐全不碰
    expect(svc.prisma.contract.update).toHaveBeenCalledWith({ where: { id: 'ct-1' }, data: { signedAssetId: 'fa-signed' } });
    expect(svc.prisma.contract.create).not.toHaveBeenCalled();
    // 旧件留档：不删对象、不删文件记录
    expect(svc.storage.delete).not.toHaveBeenCalled();
    expect(svc.prisma.fileAsset.delete).not.toHaveBeenCalled();

    // 换回旧正本 att-1 再确认：旧登记还在 → 复用（不再上传），合同改指回去
    const back = makeService();
    armConfirmWithContract(back);
    back.prisma.contract.findFirst.mockResolvedValue(existingSignedContract('fa-signed'));
    back.prisma.fileAsset.findUnique.mockResolvedValue({ id: 'fa-old' });
    const before = (readAttachmentBuffer as jest.Mock).mock.calls.length;
    await back.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER);
    expect(back.prisma.fileAsset.findUnique).toHaveBeenCalledWith({
      where: { key: 'contract-signed/pm-01-att-1.pdf' }, select: { id: true },
    });
    expect((readAttachmentBuffer as jest.Mock).mock.calls.length).toBe(before);
    expect(back.storage.upload).not.toHaveBeenCalled();
    expect(back.prisma.fileAsset.create).not.toHaveBeenCalled();
    expect(back.prisma.contract.update).toHaveBeenCalledWith({ where: { id: 'ct-1' }, data: { signedAssetId: 'fa-old' } });
  });

  it('签署版登记失败不阻塞确认：上传抛错／正本文件缺失／正本记录不属本项目 → 合同照建、signedAssetId 留空、不建文件记录，只告警', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    // 上传抛错
    const a = makeService();
    armConfirmWithContract(a);
    a.storage.upload.mockRejectedValue(new Error('minio down'));
    await expect(a.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).resolves.toMatchObject({ status: 'confirmed' });
    expect(createdContractData(a.prisma)).toMatchObject({ contractCode: 'E1', signedAssetId: null });
    expect(a.prisma.fileAsset.create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('签署版合同文件登记失败'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('minio down'));

    // 正本文件缺失（本地与对象存储都没有）
    const b = makeService();
    armConfirmWithContract(b);
    (readAttachmentBuffer as jest.Mock).mockResolvedValueOnce(null);
    await expect(b.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).resolves.toMatchObject({ status: 'confirmed' });
    expect(createdContractData(b.prisma)).toMatchObject({ signedAssetId: null });
    expect(b.storage.upload).not.toHaveBeenCalled();
    expect(b.prisma.fileAsset.create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('文件缺失'));

    // 正本记录属别的项目：不读文件、不上传
    const c = makeService();
    armConfirmWithContract(c);
    c.prisma.attachment.findUnique.mockResolvedValue({
      fileName: 'x.pdf', objectKey: 'project-management/x.pdf', mimeType: 'application/pdf', projectManagementItemId: 'pm-other',
    });
    const before = (readAttachmentBuffer as jest.Mock).mock.calls.length;
    await expect(c.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).resolves.toMatchObject({ status: 'confirmed' });
    expect((readAttachmentBuffer as jest.Mock).mock.calls.length).toBe(before);
    expect(c.storage.upload).not.toHaveBeenCalled();
    expect(createdContractData(c.prisma)).toMatchObject({ signedAssetId: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('不属本项目'));
  });

  it('合同编号：没填 → 按项目编号生成 HT-<项目编号>（再次采购轮加 -R<轮次>）；确认的编号已被别的合同占用 → 退到生成号并告警；生成号也占用 → 带随机后缀', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    // 没填、第 2 轮
    const a = makeService();
    armConfirmWithContract(a, { currentRound: 2 });
    a.setVerdict(2, { status: 'verified-pass' });
    await a.service.confirmContractVerify(PM, {}, USER);
    expect(createdContractData(a.prisma).contractCode).toBe('HT-SWHI-TP-2026122501-R2');
    expect(a.prisma.contract.findUnique).toHaveBeenCalledWith({ where: { contractCode: 'HT-SWHI-TP-2026122501-R2' }, select: { id: true } });

    // 确认的编号被占用 → 生成号
    const b = makeService();
    armConfirmWithContract(b);
    b.prisma.contract.findUnique.mockImplementation(({ where }: { where: { contractCode: string } }) =>
      Promise.resolve(where.contractCode === 'E1' ? { id: 'ct-other' } : null));
    await b.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER);
    expect(createdContractData(b.prisma).contractCode).toBe('HT-SWHI-TP-2026122501');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('合同编号 E1 已被合同 ct-other 占用'));

    // 两个都占用 → 随机后缀
    const c = makeService();
    armConfirmWithContract(c);
    c.prisma.contract.findUnique.mockResolvedValue({ id: 'ct-other' });
    await c.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER);
    expect(createdContractData(c.prisma).contractCode).toMatch(/^HT-SWHI-TP-2026122501-[0-9a-f]{8}$/);

    // 项目没有编号 → PM-<项目 id>
    const d = makeService();
    armConfirmWithContract(d, { projectCode: null });
    await d.service.confirmContractVerify(PM, {}, USER);
    expect(createdContractData(d.prisma)).toMatchObject({ contractCode: 'HT-PM-pm-01', projectCode: 'PM-pm-01' });
  });

  it('供应商关联：当前轮投标项目里按中标人名称匹配到供应商库 → 落其 id；匹配不到 → unlinked-<项目> 占位；没有投标项目 → 不查、同样占位', async () => {
    const a = makeService();
    armConfirmWithContract(a);
    a.prisma.bidProject.findFirst.mockResolvedValue({ id: 'bp-r1' });
    a.prisma.bidSupplier.findFirst.mockResolvedValue(null);
    await a.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER);
    expect(createdContractData(a.prisma)).toMatchObject({ supplierId: 'unlinked-pm-01', projectId: 'bp-r1' });

    const b = makeService();
    armConfirmWithContract(b);
    await b.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER);
    expect(b.prisma.bidSupplier.findFirst).not.toHaveBeenCalled();
    expect(createdContractData(b.prisma)).toMatchObject({ supplierId: 'unlinked-pm-01', projectId: null });
  });

  it('基本信息没登记中标人 → 拿判定原文里的乙方；两处都没有 → 不建合同、不登记签署版（确认写入照常，审计 contractId 为空）', async () => {
    const result = {
      signedSealed: true, signedSealedEvidence: '', partyA: '甲公司', partyB: '判定原文乙方', contractNumber: null, contractAmount: null, paymentPerformance: null, contractSignDate: null,
    };
    const a = makeService();
    armConfirmWithContract(a, { awardedSupplier: null }, { result });
    await a.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER);
    expect(createdContractData(a.prisma)).toMatchObject({ supplierName: '判定原文乙方' });

    const b = makeService();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    armConfirmWithContract(b, { awardedSupplier: null });
    await expect(b.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).resolves.toMatchObject({ status: 'confirmed' });
    expect(b.prisma.contract.create).not.toHaveBeenCalled();
    expect(b.prisma.contract.findUnique).not.toHaveBeenCalled();
    expect(b.storage.upload).not.toHaveBeenCalled();
    expect(b.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ details: expect.objectContaining({ contractId: null, contractCreated: null }) }),
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('未登记中标人'));
  });

  it('事务失败且该键没有文件记录 → 本次上传的签署版对象顺手清掉（best-effort），确认写入整体回滚、合同不留在库里', async () => {
    const svc = makeService();
    armConfirmWithContract(svc);
    svc.prisma.auditLog.create.mockRejectedValue(new Error('audit down'));
    await expect(svc.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).rejects.toThrow('audit down');
    // 删前按键查过文件记录：登记前查一次（无 → 上传）、清理前再查一次（无 → 删）
    expect(svc.prisma.fileAsset.findUnique).toHaveBeenCalledTimes(2);
    expect(svc.prisma.fileAsset.findUnique).toHaveBeenLastCalledWith({
      where: { key: 'contract-signed/pm-01-att-1.pdf' }, select: { id: true },
    });
    expect(svc.storage.delete).toHaveBeenCalledWith('contract-signed/pm-01-att-1.pdf');
    // 内存 Map 里结论仍是 verified-pass（事务替身回滚）
    await expect(svc.service.getContractVerify(PM)).resolves.toMatchObject({ status: 'verified-pass' });
  });

  it('事务失败但该键已有文件记录（并发确认：先到的一次已提交认领）→ 不删对象，对象存活、先到者的合同仍可下载（修复轮 2）', async () => {
    const svc = makeService();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    armConfirmWithContract(svc);
    // 登记前查重：还没有（先到的一次尚未提交）→ 本次上传；事务失败后清理前再查：先到的一次已提交，行在
    svc.prisma.fileAsset.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'fa-first' });
    svc.prisma.auditLog.create.mockRejectedValue(new Error('version changed'));
    await expect(svc.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).rejects.toThrow('version changed');
    expect(svc.storage.upload).toHaveBeenCalledTimes(1);
    expect(svc.storage.delete).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('已有文件记录'));
  });

  it('事务失败且查文件记录也出错 → 拿不准就不删（宁留孤儿对象），只告警，事务原来的错误照常抛出', async () => {
    const svc = makeService();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    armConfirmWithContract(svc);
    svc.prisma.fileAsset.findUnique.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('db down'));
    svc.prisma.auditLog.create.mockRejectedValue(new Error('audit down'));
    await expect(svc.service.confirmContractVerify(PM, { contractNumber: 'E1' }, USER)).rejects.toThrow('audit down');
    expect(svc.storage.delete).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});

describe('manualPassContractVerify 人工确认通过', () => {
  it('理由空白 → 400 CONTRACT_VERIFY_REASON_REQUIRED；超过 200 字 → 400 CONTRACT_VERIFY_REASON_TOO_LONG；都不落库', async () => {
    const { service, prisma } = makeService();
    const blank = await err(service.manualPassContractVerify(PM, { reason: '   ' }, USER));
    expect(blank.response.code).toBe('CONTRACT_VERIFY_REASON_REQUIRED');
    const long = await err(service.manualPassContractVerify(PM, { reason: '长'.repeat(201) }, USER));
    expect(long.response.code).toBe('CONTRACT_VERIFY_REASON_TOO_LONG');
    expect(prisma.systemConfig.upsert).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('从未校验直接人工通过 → 结论 manual-passed（判定原文为空）、理由与操作人、审计 CONTRACT_VERIFY_MANUAL_PASS', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 2 });
    prisma.user.findUnique.mockResolvedValue({ displayName: '张三', username: 'Swhi-CGZX-05' });
    const r = await service.manualPassContractVerify(PM, { reason: ' 扫描件签章识别不出，已人工核对原件 ' }, USER);
    expect(r).toMatchObject({
      status: 'manual-passed', round: 2, result: null, checks: null,
      manualPassReason: '扫描件签章识别不出，已人工核对原件', manualPassedBy: 'u-1', manualPassedByName: '张三',
    });
    const keys = (prisma.systemConfig.upsert.mock.calls as Array<[{ where: { key: string } }]>).map(([a]) => a.where.key);
    expect(keys).toEqual([contractVerifyKey(PM, 2)]);
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u-1', action: 'CONTRACT_VERIFY_MANUAL_PASS', resourceId: PM,
        details: expect.objectContaining({ round: 2, reason: '扫描件签章识别不出，已人工核对原件', previousStatus: null }),
      }),
    });
    // 人工通过不写基本信息三字段
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('校验未过后人工通过 → 保留判定原文与三项判定，审计记 previousStatus=verified-fail', async () => {
    const { service, prisma, setVerdict } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
    setVerdict(1, { status: 'verified-fail', checks: { signedSealedOk: false, partyAOk: true, partyBOk: true }, result: { signedSealed: false, signedSealedEvidence: '', partyA: '甲公司', partyB: '乙公司', contractNumber: null, contractAmount: null, paymentPerformance: null, contractSignDate: null } });
    const r = await service.manualPassContractVerify(PM, { reason: '模型误判' }, USER);
    expect(r).toMatchObject({ status: 'manual-passed', checks: { signedSealedOk: false, partyAOk: true, partyBOk: true }, manualPassReason: '模型误判' });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ details: expect.objectContaining({ previousStatus: 'verified-fail', previousChecks: { signedSealedOk: false, partyAOk: true, partyBOk: true } }) }),
    });
  });

  it('项目已归档 → 409 PMI_NOT_ACTIVE', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ARCHIVED' });
    const e = await err(service.manualPassContractVerify(PM, { reason: '补办' }, USER));
    expect(e.response.code).toBe('PMI_NOT_ACTIVE');
  });
});
