/**
 * 上传拆段（2026-11-25）：阶段附件上传分成「同步段」与「提取段」。
 *  - 同步段 addStageAttachment：规则校验、落盘、建附件记录，到这里就返回，不碰文档解析；
 *  - 提取段 extractStageAttachmentFields：解析正文、把识别到的字段经条件写入落库，在后台任务里跑。
 *
 * 文件里的 makeService / FILE / internals / armTenderExtract / inMemoryRow 供在同一文件里
 * 追加的用例复用。末尾的「extractTenderFields 落库」是「AI 提取」的落库用例（同一个条件写入器），
 * 也借这些工厂与替身。
 */
import { Logger } from '@nestjs/common';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import * as fieldExtractor from './docx/field-extractor';
import { getTenderTextCachePath, isTenderMainFile, tenderTextCachePathFor } from './docx/file-utils';
import { ProjectManagementService } from './project-management.service';

// 只替身本文件走得到的四个函数，默认都按「成功、无返回值」回 Promise（与真实 fs 同形——
// 代码里的 await / .catch 不会因为替身返回 undefined 而报错）。其余 fs 函数保持 undefined：
// 用例若意外走到别的读写会直接抛错，而不是悄悄写盘。
jest.mock('node:fs/promises', () => ({
  mkdir: jest.fn().mockResolvedValue(undefined),
  readFile: jest.fn().mockResolvedValue(undefined),
  writeFile: jest.fn().mockResolvedValue(undefined),
  unlink: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../common/attachment-object-store', () => ({
  readAttachmentBuffer: jest.fn(),
  // 默认按「副本写成功」：回空会让 persistUploadedFile 打一条「MinIO 副本失败」警告
  writeAttachmentCopy: jest.fn().mockResolvedValue(true),
  removeAttachmentCopy: jest.fn(),
}));

const readFileMock = readFile as jest.MockedFunction<typeof readFile>;
const writeFileMock = writeFile as jest.MockedFunction<typeof writeFile>;
const mkdirMock = mkdir as jest.MockedFunction<typeof mkdir>;
const unlinkMock = unlink as jest.MockedFunction<typeof unlink>;

const TEXT = 'x'.repeat(80);
const FILE = (name: string) => ({ originalname: name, mimetype: 'application/pdf', size: 1024, buffer: Buffer.from('x') }) as never;
type Internals = {
  aiMinimalPolish: (text: string) => Promise<string>;
  aiNormalizeBidOpeningTime: (text: string) => Promise<string>;
  extractBidOpeningTimeFromText: (text: string) => string | null;
  syncBidProjectOpeningFromPmi: (projectId: string, bidOpeningTime: string) => Promise<void>;
};
const internals = (service: ProjectManagementService) => service as unknown as Internals;

/** 每次调用都给一套全新的 prisma 与文档解析替身，用例之间不共享状态。只列本文件用得到的三张表。 */
function makeService(overrides: { llm?: unknown } = {}) {
  const documentParser = { parse: jest.fn(), parseWithOcr: jest.fn() };
  // findUnique 回的是整行（不按 select 裁剪）；inMemoryRow 会改写 projectManagementItem 这两处的实现
  const prisma = {
    projectManagementItem: { findUnique: jest.fn(), update: jest.fn() },
    projectManagementStage: {
      findFirst: jest.fn().mockResolvedValue({ id: 'stage-1', attachments: [] }),
    },
    attachment: {
      create: jest.fn().mockResolvedValue({ id: 'att-1' }),
      findUnique: jest.fn().mockResolvedValue({ id: 'att-1' }),
    },
  };
  const archiveFlow = { onTerminalAttachmentUploaded: jest.fn().mockResolvedValue(undefined) };
  const service = new ProjectManagementService(
    prisma as never,
    {} as never, // gbCode
    {} as never, // aiService
    (overrides.llm ?? {}) as never, // llm（合同的 AI 提取）
    {} as never, // ocr（第 5 位必选，df6127cfa 挪入必选区；本文件不走红戳检测）
    documentParser as never,
    {} as never, // storage
    {} as never, // archiveScope
    archiveFlow as never, // archiveFlow（定标/合同步骤上传即触发，所以给个可调用的替身）
    {} as never, // stageCompliance
    {} as never, // notificationService
    {} as never, // scoreStandardValidator
    {} as never, // companyScope
  );
  return { service, prisma, documentParser, archiveFlow, readFileMock, writeFileMock, mkdirMock, unlinkMock };
}

/** 只静音 Logger.log：提取段沿途的正常日志（提取结果、字符数）不刷进测试输出。
 *  warn / error 不静音——它们是异常信号，出现在输出里就该被看见 */
function muteRoutineLogs() {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
}

/** 固定「谈判文件」提取的两步产物，避开正则对文本的依赖；onNormalize 在慢步骤（大模型归一化）执行时回调 */
function armTenderExtract(service: ProjectManagementService, onNormalize?: () => void) {
  jest.spyOn(fieldExtractor, 'extractProjectOverviewFromText').mockReturnValue('机器概况');
  jest.spyOn(internals(service), 'aiMinimalPolish').mockImplementation(async (t) => t);
  jest.spyOn(internals(service), 'extractBidOpeningTimeFromText').mockReturnValue('2027-01-01 09:00');
  jest.spyOn(internals(service), 'aiNormalizeBidOpeningTime').mockImplementation(async (t) => { onNormalize?.(); return t; });
  return jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
}

/** 内存里的项目行：findUnique 回它的快照，update 往里合并 */
function inMemoryRow(prisma: { projectManagementItem: { findUnique: jest.Mock; update: jest.Mock } }, row: Record<string, unknown>) {
  prisma.projectManagementItem.findUnique.mockImplementation(async () => ({ status: 'ACTIVE', ...row, procurementMethod: '直接采购' }));
  prisma.projectManagementItem.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => { Object.assign(row, data); return {}; });
  return row;
}

const TENDER_TEXT = expect.stringContaining('tender-text-pm-01');

beforeEach(() => {
  muteRoutineLogs();
});

afterEach(() => {
  // fieldExtractor 是模块级的：spy 不还原会残留到后面的用例
  jest.restoreAllMocks();
  // fs 替身也是模块级的，只清调用记录（mockReset 会把实现一并清掉）
  for (const mock of [readFileMock, writeFileMock, mkdirMock, unlinkMock]) mock.mockClear();
});

describe('前提', () => {
  it('isTenderMainFile 认「谈判文件.pdf」与「采购文件（新版）.pdf」都是采购文件主文件', () => {
    expect(isTenderMainFile('谈判文件.pdf')).toBe(true);
    expect(isTenderMainFile('采购文件（新版）.pdf')).toBe(true);
  });
});

describe('addStageAttachment 同步段', () => {
  it('建完附件记录即返回，不碰文档解析', async () => {
    const { service, prisma, documentParser } = makeService();
    inMemoryRow(prisma, { status: 'ACTIVE', currentRound: 1 });
    const r = await service.addStageAttachment('pm-01', 'EXPERT_SELECTION', FILE('专家抽取结果单.pdf'), 'u1');
    expect(r.record).toMatchObject({ id: 'att-1' });
    expect(r.absolutePath).toEqual(expect.any(String));
    expect(prisma.attachment.create).toHaveBeenCalledTimes(1);
    expect(documentParser.parse).not.toHaveBeenCalled();
  });

  it('上传采购文件主文件 → 立即清掉项目的文本缓存', async () => {
    const { service, prisma, unlinkMock } = makeService();
    inMemoryRow(prisma, { status: 'ACTIVE', currentRound: 1 });
    await service.addStageAttachment('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), 'u1');
    expect(unlinkMock).toHaveBeenCalledWith(TENDER_TEXT);
  });

  it('上传其他文件不清文本缓存', async () => {
    const { service, prisma, unlinkMock } = makeService();
    inMemoryRow(prisma, { status: 'ACTIVE', currentRound: 1 });
    await service.addStageAttachment('pm-01', 'EXPERT_SELECTION', FILE('专家抽取结果单.pdf'), 'u1');
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  // —— 以下是简报之外补的用例：清缓存条件的另一半，以及随附件记录一起挪到同步段末尾的归档联动 ——

  it('采购文件步骤里不是主文件的附件（审批表）不清文本缓存', async () => {
    const { service, prisma, unlinkMock } = makeService();
    inMemoryRow(prisma, { status: 'ACTIVE', currentRound: 1 });
    await service.addStageAttachment('pm-01', 'TENDER_DOCUMENT', FILE('采购文件审批表.pdf'), 'u1');
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it('归档待办联动：定标、合同步骤的上传触发，其他步骤不触发', async () => {
    const firedTimes = async (stageKey: string) => {
      const { service, prisma, archiveFlow } = makeService();
      inMemoryRow(prisma, { status: 'ACTIVE', currentRound: 1 });
      await service.addStageAttachment('pm-01', stageKey, FILE('附件.pdf'), 'u1');
      return archiveFlow.onTerminalAttachmentUploaded.mock.calls.length;
    };
    expect(await firedTimes('AWARD_DECISION')).toBe(1);
    expect(await firedTimes('CONTRACT')).toBe(1);
    expect(await firedTimes('TENDER_DOCUMENT')).toBe(0);
  });
});

describe('extractStageAttachmentFields', () => {
  it('提取值经条件写入落库，并回传库里的提取信息', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(fieldExtractor, 'extractExpertInfoFromText').mockReturnValue('张三、李四');
    const row = inMemoryRow(prisma, { expertInfo: null });
    const r = await service.extractStageAttachmentFields('pm-01', 'EXPERT_SELECTION', FILE('专家抽取结果单.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { expertInfo: '张三、李四' } });
    expect(row.expertInfo).toBe('张三、李四');
    expect(r.extractedInfo).toMatchObject({ expertInfo: '张三、李四' });
  });

  it('开标时间真的写进去了才联动投标项目', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00' });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith('pm-01', '2027-01-01 09:00');
  });

  it('识别期间人工改过的开标时间不写，联动也不做；没被改过的概况照写', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, () => { row.bidOpeningTime = '人工确认的时间'; });
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '人工确认的时间' });
    expect(sync).not.toHaveBeenCalled();
  });

  it('附件已被删除 → 不写库、不联动、不回写文本缓存', async () => {
    const { service, prisma, documentParser, writeFileMock } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    prisma.attachment.findUnique.mockResolvedValue(null);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-gone' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ projectOverview: null, bidOpeningTime: null });
    expect(sync).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalledWith(TENDER_TEXT, expect.anything(), expect.anything());
  });

  it('自己是本步骤最新的采购文件主文件 → 回写文本缓存', async () => {
    const { service, prisma, documentParser, writeFileMock } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    prisma.attachment.findUnique.mockResolvedValue({ projectManagementStage: { attachments: [{ id: 'att-1', fileName: '谈判文件.pdf', createdAt: new Date('2026-11-01T00:00:00Z') }] } });
    armTenderExtract(service);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(writeFileMock).toHaveBeenCalledWith(TENDER_TEXT, expect.any(String), 'utf8');
  });

  it('自己已不是最新的采购文件主文件 → 字段照写，但不回写文本缓存', async () => {
    const { service, prisma, documentParser, writeFileMock } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    prisma.attachment.findUnique.mockResolvedValue({ projectManagementStage: { attachments: [
      { id: 'att-9', fileName: '采购文件（新版）.pdf', createdAt: new Date('2026-11-02T00:00:00Z') },
      { id: 'att-1', fileName: '谈判文件.pdf', createdAt: new Date('2026-11-01T00:00:00Z') },
    ] } });
    armTenderExtract(service);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(row).toMatchObject({ bidOpeningTime: '2027-01-01 09:00' });
    expect(writeFileMock).not.toHaveBeenCalledWith(TENDER_TEXT, expect.anything(), expect.anything());
  });

  // —— 以下是简报之外补的用例：另外三段提取的写入同样改走了条件写入器 ——

  it('定标审批表：投标单位、中标供应商经条件写入落库，并回传库里的提取信息', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(fieldExtractor, 'extractBiddingUnitsFromText').mockReturnValue('甲公司、乙公司');
    jest.spyOn(fieldExtractor, 'extractAwardedSupplierFromAwardTable').mockReturnValue('中标供应商A');
    inMemoryRow(prisma, { biddingUnits: null, awardedSupplier: null });
    const r = await service.extractStageAttachmentFields('pm-01', 'AWARD_DECISION', FILE('定标审批表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update.mock.calls.map(([{ data }]) => data)).toEqual([
      { biddingUnits: '甲公司、乙公司' },
      { awardedSupplier: '中标供应商A' },
    ]);
    expect(r.extractedInfo).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: '中标供应商A' });
  });

  it('立项申请表：项目尚未登记立项时间 → 回填（落本地零点）', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    // 立项时间的正则提取不在本用例的考察范围：拿真实函数对空文本的产物当模板，只换立项时间
    const blank = service.extractInitiationFieldsFromText('');
    jest.spyOn(service, 'extractInitiationFieldsFromText').mockReturnValue({ ...blank, initiationDate: '2026-03-18' });
    inMemoryRow(prisma, { initiationDate: null });
    await service.extractStageAttachmentFields('pm-01', 'INITIATION', FILE('立项申请表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-01' },
      data: { initiationDate: new Date('2026-03-18T00:00:00') },
    });
  });

  it('立项申请表：项目已登记立项时间 → 不覆盖（仅空值回填）', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const blank = service.extractInitiationFieldsFromText('');
    jest.spyOn(service, 'extractInitiationFieldsFromText').mockReturnValue({ ...blank, initiationDate: '2026-03-18' });
    inMemoryRow(prisma, { initiationDate: new Date('2026-03-01T00:00:00') });
    await service.extractStageAttachmentFields('pm-01', 'INITIATION', FILE('立项申请表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  // —— 合同校验（2026-12-22 spec 2026-12-22-contract-verify-design §2.3）：合同步骤上传不再自动写入基本信息，
  //    编号/金额/支付履约改由「合同校验」判定通过、经办人确认后写入；供应商名也不再从合同文本回写（校验要拿
  //    项目已存的中标人核对合同乙方）。提取照跑、只进日志 ——

  /** 收集 Logger.log 的输出（覆盖 beforeEach 的静音桩），断言「只进日志」的两行 */
  function captureLogs(): string[] {
    const logs: string[] = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    return logs;
  }

  it('合同正本：模型照常提取，但编号/金额/支付履约/供应商一律不写库；日志记提取结果与「已提取、待合同校验确认后写入」', async () => {
    const paymentPerformance = '预付款 30%\n到货款 60%\n质保金 10%';
    const chatJson = jest.fn().mockResolvedValue({ contractNumber: 'SCN0CK2026001', contractAmount: 123456.78, paymentPerformance });
    const { service, prisma, documentParser } = makeService({ llm: { chatJson } });
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(fieldExtractor, 'extractAwardedSupplierFromContract').mockReturnValue('某供应商');
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null, paymentPerformance: null, awardedSupplier: null });
    const logs = captureLogs();
    const r = await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('购销合同（E202604062）.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null, paymentPerformance: null, awardedSupplier: null });
    // 回给前端的是库里当时的提取信息（StageExtractedInfo 不含支付履约）——一字未变
    expect(r.extractedInfo).toMatchObject({ contractNumber: null, contractAmount: null, awardedSupplier: null });
    expect(logs.some((l) => l.includes('[CONTRACT][AI]') && l.includes('E202604062'))).toBe(true);
    expect(logs.some((l) => l.includes('已提取、待合同校验确认后写入'))).toBe(true);
  });

  it('合同评审表/审批表（同属合同步骤附件）同样不写', async () => {
    const chatJson = jest.fn().mockResolvedValue({ contractNumber: 'E202604062', contractAmount: 1 });
    const { service, prisma, documentParser } = makeService({ llm: { chatJson } });
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null });
    await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('合同评审表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    // 评审表分支：提示词只要编号+金额
    expect(chatJson.mock.calls[0][1]).toContain('合同评审表或合同审批表');
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null });
  });

  it('合同：模型提取失败回退正则——同样只进日志，不写库', async () => {
    const chatJson = jest.fn().mockRejectedValue(new Error('llm down'));
    const { service, prisma, documentParser } = makeService({ llm: { chatJson } });
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(fieldExtractor, 'extractContractNumberFromText').mockReturnValue('E-FALLBACK');
    jest.spyOn(fieldExtractor, 'extractContractAmountFromText').mockReturnValue(9.9);
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null });
    const logs = captureLogs();
    await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('购销合同.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null });
    expect(logs.some((l) => l.includes('已提取、待合同校验确认后写入') && l.includes('E-FALLBACK'))).toBe(true);
  });

  it('其他阶段的提取写入不受影响（定标审批表仍写投标单位与中标供应商）', async () => {
    const { service, prisma, documentParser } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(fieldExtractor, 'extractBiddingUnitsFromText').mockReturnValue('甲公司、乙公司');
    inMemoryRow(prisma, { biddingUnits: null, awardedSupplier: null });
    await service.extractStageAttachmentFields('pm-01', 'AWARD_DECISION', FILE('定标审批表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { biddingUnits: '甲公司、乙公司' } });
  });
});

describe('采购文件文本缓存路径', () => {
  it('tenderTextCachePathFor 只算路径，不建目录', () => {
    expect(tenderTextCachePathFor('pm-01')).toBe('/tmp/project-management-cache/tender-text-pm-01.txt');
    expect(mkdirMock).not.toHaveBeenCalled();
  });

  it('getTenderTextCachePath 先建目录，再返回同一个路径', () => {
    expect(getTenderTextCachePath('pm-01')).toBe(tenderTextCachePathFor('pm-01'));
    expect(mkdirMock).toHaveBeenCalledWith('/tmp/project-management-cache', { recursive: true });
  });
});

describe('extractTenderFields 落库', () => {
  // 命中文本缓存：readFile 回正文，就不去找附件、不读文档。fs 替身是模块级的，设了实现要自己还原，
  // 否则会漏到别的 describe
  beforeEach(() => {
    readFileMock.mockResolvedValue(TEXT);
  });
  afterEach(() => {
    // 还原成模块级的默认实现（回「成功、无返回值」）；替身按真实 readFile 的签名定型，不收 undefined
    (readFileMock as jest.Mock).mockResolvedValue(undefined);
  });

  it('字段没被人动过 → 照写，并联动投标项目', async () => {
    const { service, prisma } = makeService();
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service);
    await service.extractTenderFields('pm-01');
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00' });
    expect(sync).toHaveBeenCalledWith('pm-01', '2027-01-01 09:00');
  });

  it('计算期间被人工改过的开标时间不写，联动也不做', async () => {
    const { service, prisma } = makeService();
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, () => { row.bidOpeningTime = '人工确认的时间'; });
    await service.extractTenderFields('pm-01');
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '人工确认的时间' });
    expect(sync).not.toHaveBeenCalled();
  });

  // —— 以下是简报之外补的用例：落库条件里另一半（dryRun 不落库），以及条件写入带来的项目状态闸 ——

  it('dryRun（变更弹窗预填）→ 只返回提取值，不落库、不联动', async () => {
    const { service, prisma } = makeService();
    inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service);
    const r = await service.extractTenderFields('pm-01', undefined, true);
    // cb48b44b3 起工期要求/报名方式也走 AI 提取（未命中为 null）——期望随提取面同步
    expect(r).toEqual({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00', registrationMethod: null, scheduleRequirements: null });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it('识别期间项目已归档 → 一步都不写，也不联动', async () => {
    const { service, prisma } = makeService();
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, () => { row.status = 'ARCHIVED'; });
    await service.extractTenderFields('pm-01');
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });
});
