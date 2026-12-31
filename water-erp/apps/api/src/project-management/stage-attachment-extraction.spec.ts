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
import { getTenderTextCachePath, isTenderMainFile, tenderTextCachePathFor } from './docx/file-utils';
import { AWARD_FIELD_SPECS, CONTRACT_FIELD_SPECS, EXPERT_FIELD_SPECS, INITIATION_FIELD_SPECS, ProjectManagementService, TENDER_FIELD_SPECS } from './project-management.service';
import { EXTRACTED_FIELD_KEYS } from './extracted-field-writer';
import { AiFieldExtractService, type ExtractedFieldValue } from './ai-field-extract.service';
import { EXTRACTION_PROMPT_VERSION } from './prompts/extraction.prompt';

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
  aiNormalizeBidOpeningTime: (text: string) => Promise<string>;
  syncBidProjectOpeningFromPmi: (projectId: string, bidOpeningTime: string) => Promise<void>;
  extractFileText: (filePath: string, mimeType: string, fileName: string, maxChars?: number) => Promise<string>;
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
    // 提取出处留痕落这里（ai-provenance-store：读—合并—条件更新）：默认库里没有这个项目的留痕，写一律成功
    systemConfig: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: { data: { value: string } }) => { provenanceWrites.push(data.value); return {}; }),
      updateMany: jest.fn(async ({ data }: { data: { value: string } }) => { provenanceWrites.push(data.value); return { count: 1 }; }),
    },
  };
  /** 出处留痕按调用顺序写进去的值（建行与条件更新都算） */
  const provenanceWrites: string[] = [];
  const archiveFlow = { onTerminalAttachmentUploaded: jest.fn().mockResolvedValue(undefined) };
  // 统一字段提取（2026-12-29）：真实服务套一个桩 LlmService；要指定提取结果的用例 spy aiFieldExtract.extractFieldsWithAi
  const extractLlm = { chatJson: jest.fn(), getModel: jest.fn().mockReturnValue(null) };
  const aiFieldExtract = new AiFieldExtractService(extractLlm as never);
  const service = new ProjectManagementService(
    prisma as never,
    {} as never, // gbCode
    {} as never, // aiService
    // llm：出处留痕要记实际用的模型名，默认给个替身名；合同的 AI 提取用例自己传 chatJson
    (overrides.llm ?? { getModel: jest.fn().mockReturnValue('stub-model') }) as never,
    {} as never, // ocr（第 5 位必选，df6127cfa 挪入必选区；本文件不走红戳检测）
    documentParser as never,
    {} as never, // storage
    {} as never, // archiveScope
    archiveFlow as never, // archiveFlow（定标/合同步骤上传即触发，所以给个可调用的替身）
    {} as never, // stageCompliance
    {} as never, // notificationService
    {} as never, // scoreStandardValidator
    {} as never, // companyScope
    aiFieldExtract, // aiFieldExtract（2026-12-29 统一字段提取：立项时间回填、定标/开标评标与专家抽取步骤的附件提取走它）
  );
  return { service, prisma, documentParser, archiveFlow, aiFieldExtract, extractLlm, provenanceWrites, readFileMock, writeFileMock, mkdirMock, unlinkMock };
}

/** 只静音 Logger.log：提取段沿途的正常日志（提取结果、字符数）不刷进测试输出。
 *  warn / error 不静音——它们是异常信号，出现在输出里就该被看见 */
function muteRoutineLogs() {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
}

/** 固定「谈判文件」提取的产物（2026-12-29 AI 权威化 #7–#10：概况与开标时间恒走统一提取服务）；
 *  onNormalize 在慢步骤（大模型归一化）执行时回调 */
function armTenderExtract(service: ProjectManagementService, aiFieldExtract: AiFieldExtractService, onNormalize?: () => void) {
  jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
    projectOverview: { value: '机器概况', provenance: 'verbatim', quote: '本项目采购安全监测设备一批。' },
    bidOpeningTime: { value: '2027-01-01 09:00', provenance: 'verbatim', quote: '开启时间：2027-01-01 09:00' },
  });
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
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      expertInfo: { value: '张三|某设计院|测绘|高级工程师|正选', provenance: 'verbatim', quote: '张三 某设计院 测绘 高级工程师' },
    });
    const row = inMemoryRow(prisma, { expertInfo: null });
    const r = await service.extractStageAttachmentFields('pm-01', 'EXPERT_SELECTION', FILE('专家抽取结果单.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { expertInfo: '张三|某设计院|测绘|高级工程师|正选' } });
    expect(row.expertInfo).toBe('张三|某设计院|测绘|高级工程师|正选');
    expect(r.extractedInfo).toMatchObject({ expertInfo: '张三|某设计院|测绘|高级工程师|正选' });
  });

  it('开标时间真的写进去了才联动投标项目', async () => {
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00' });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith('pm-01', '2027-01-01 09:00');
  });

  it('识别期间人工改过的开标时间不写，联动也不做；没被改过的概况照写', async () => {
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract, () => { row.bidOpeningTime = '人工确认的时间'; });
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '人工确认的时间' });
    expect(sync).not.toHaveBeenCalled();
  });

  it('附件已被删除 → 不写库、不联动、不回写文本缓存', async () => {
    const { service, prisma, documentParser, aiFieldExtract, writeFileMock } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    prisma.attachment.findUnique.mockResolvedValue(null);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-gone' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ projectOverview: null, bidOpeningTime: null });
    expect(sync).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalledWith(TENDER_TEXT, expect.anything(), expect.anything());
  });

  it('自己是本步骤最新的采购文件主文件 → 回写文本缓存', async () => {
    const { service, prisma, documentParser, aiFieldExtract, writeFileMock } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    prisma.attachment.findUnique.mockResolvedValue({ projectManagementStage: { attachments: [{ id: 'att-1', fileName: '谈判文件.pdf', createdAt: new Date('2026-11-01T00:00:00Z') }] } });
    armTenderExtract(service, aiFieldExtract);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(writeFileMock).toHaveBeenCalledWith(TENDER_TEXT, expect.any(String), 'utf8');
  });

  it('自己已不是最新的采购文件主文件 → 字段照写，但不回写文本缓存', async () => {
    const { service, prisma, documentParser, aiFieldExtract, writeFileMock } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    prisma.attachment.findUnique.mockResolvedValue({ projectManagementStage: { attachments: [
      { id: 'att-9', fileName: '采购文件（新版）.pdf', createdAt: new Date('2026-11-02T00:00:00Z') },
      { id: 'att-1', fileName: '谈判文件.pdf', createdAt: new Date('2026-11-01T00:00:00Z') },
    ] } });
    armTenderExtract(service, aiFieldExtract);
    await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(row).toMatchObject({ bidOpeningTime: '2027-01-01 09:00' });
    expect(writeFileMock).not.toHaveBeenCalledWith(TENDER_TEXT, expect.anything(), expect.anything());
  });

  // —— 2026-12-29 AI 权威化 #7：上传自动提取恒走统一提取服务，不再「正则优先、AI 兜底」 ——

  describe('采购文件提取走统一提取服务（AI 权威化 #7）', () => {
    it('两个字段一次提齐：正文与字段集原样交给统一提取服务，上下文带采购方式', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        projectOverview: { value: '机器概况', provenance: 'verbatim', quote: '本项目采购安全监测设备一批。' },
        bidOpeningTime: { value: '2027-01-01 09:00', provenance: 'verbatim', quote: '开启时间：2027-01-01 09:00' },
      });
      jest.spyOn(internals(service), 'aiNormalizeBidOpeningTime').mockImplementation(async (t) => t);
      const sync = jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
      const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(extract).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledWith(TEXT, TENDER_FIELD_SPECS, { context: '采购方式 直接采购' });
      expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00' });
      expect(sync).toHaveBeenCalledTimes(1);
    });

    it('AI 未取到（none）→ 一个都不写：不碰库、不联动、不留出处', async () => {
      const { service, prisma, documentParser, aiFieldExtract, provenanceWrites } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        projectOverview: { value: null, provenance: 'none' },
        bidOpeningTime: { value: null, provenance: 'none' },
      });
      const sync = jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
      const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
      expect(row).toEqual({ projectOverview: null, bidOpeningTime: null });
      expect(sync).not.toHaveBeenCalled();
      expect(provenanceWrites).toEqual([]);
    });

    it('只取到概况（开标时间 none）→ 概况照写，联动不做', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        projectOverview: { value: '机器概况', provenance: 'verbatim', quote: '本项目采购安全监测设备一批。' },
        bidOpeningTime: { value: null, provenance: 'none' },
      });
      const sync = jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
      const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: null });
      expect(prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
      expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { projectOverview: '机器概况' } });
      expect(sync).not.toHaveBeenCalled();
    });

    it('写进去了才留出处：出处落 TENDER_DOCUMENT 场景，条目是统一提取服务的原始结果', async () => {
      const made = makeService();
      const { service, prisma, documentParser } = made;
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        projectOverview: { value: '机器概况', provenance: 'verbatim', quote: '本项目采购安全监测设备一批。' },
        bidOpeningTime: { value: '2027-01-01 09:00', provenance: 'normalized', note: '原文「2027-1-1 9:00」补零归一' },
      });
      jest.spyOn(internals(service), 'aiNormalizeBidOpeningTime').mockImplementation(async (t) => t);
      jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
      inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(made.provenanceWrites).toHaveLength(1);
      const stored = JSON.parse(made.provenanceWrites[0]);
      expect(Object.keys(stored.extractedFields)).toEqual(['TENDER_DOCUMENT']);
      const scene = stored.extractedFields.TENDER_DOCUMENT;
      expect(Object.keys(scene).sort()).toEqual(['bidOpeningTime', 'projectOverview']);
      // 条目是统一提取服务的原始结果：开标时间存的是归一化前的模型原值与出处
      expect(scene.projectOverview).toMatchObject({ provenance: 'verbatim', quote: '本项目采购安全监测设备一批。' });
      expect(scene.bidOpeningTime).toMatchObject({ provenance: 'normalized', note: '原文「2027-1-1 9:00」补零归一' });
      expect(scene.projectOverview).not.toHaveProperty('applied');
    });

    it('两字段都取到了、条件写入全挡下 → 不留出处（provenance 为空）', async () => {
      const { service, prisma, documentParser, aiFieldExtract, provenanceWrites } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
        row.status = 'ARCHIVED'; // 识别期间项目已归档：条件写入一步都不写
        return {
          projectOverview: { value: '机器概况', provenance: 'verbatim' },
          bidOpeningTime: { value: '2027-01-01 09:00', provenance: 'verbatim' },
        };
      });
      jest.spyOn(internals(service), 'aiNormalizeBidOpeningTime').mockImplementation(async (t) => t);
      const sync = jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(row).toEqual({ projectOverview: null, bidOpeningTime: null, status: 'ARCHIVED' });
      expect(sync).not.toHaveBeenCalled();
      expect(provenanceWrites).toEqual([]);
    });

    it('概况超出落库口长度闸 → 截断后写入（终极闸保留）', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      const long = '本项目采购安全监测设备。'.repeat(30);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        projectOverview: { value: long, provenance: 'verbatim', quote: long },
        bidOpeningTime: { value: null, provenance: 'none' },
      });
      const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect((row.projectOverview as string).length).toBeLessThanOrEqual(220);
      expect(row.projectOverview).not.toBe(long);
    });
  });

  // —— 2026-12-30 终审 I-2：采购文件的取文窗口从 8000 字放大到 60000 字 ——

  describe('采购文件取文窗口（终审 I-2：8000 → 60000）', () => {
    const WINDOW = 60_000;
    /** 外部编制的文书版式：封面、目录、前附表与须知在前，概况章排在 8000 字之后，60000 字之后还有内容。
     *  两处记号：窗口内的落在 8000 与 60000 之间（默认的 8000 字窗口看不到，放大后看得到），窗口外的落在 60000 之后 */
    const IN_WINDOW_MARK = '第一章 项目概况：本项目采购办公家具一批，含工位与会议桌（窗口内）。';
    const OUT_OF_WINDOW_MARK = '（60000 字之外的正文）。';
    const LONG_TENDER = [
      '须知条款。'.repeat(1_720), // 8600 字：概况章因此排在 8000 字之后
      IN_WINDOW_MARK,
      '补充条款。'.repeat(10_300), // 51500 字：把下一处记号推到 60000 字之外
      OUT_OF_WINDOW_MARK,
      '尾部条款。'.repeat(2_000),
    ].join('\n');

    it('前提：样本够长，窗口内的记号在 8000 字之后、窗口外的记号在 60000 字之后', () => {
      expect(LONG_TENDER.length).toBeGreaterThan(WINDOW);
      expect(LONG_TENDER.indexOf(IN_WINDOW_MARK)).toBeGreaterThan(8000);
      expect(LONG_TENDER.indexOf(IN_WINDOW_MARK)).toBeLessThan(WINDOW - IN_WINDOW_MARK.length);
      expect(LONG_TENDER.indexOf(OUT_OF_WINDOW_MARK)).toBeGreaterThan(WINDOW);
    });

    /** 上传自动提取的一次完整替身：解析器回样本正文，统一提取服务回固定的值。extract 是统一提取服务的桩（看它收到的正文） */
    const armUpload = () => {
      const made = makeService();
      made.documentParser.parse.mockResolvedValue(LONG_TENDER);
      const extract = jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        projectOverview: { value: '机器概况', provenance: 'verbatim', quote: IN_WINDOW_MARK },
        bidOpeningTime: { value: null, provenance: 'none' },
      });
      jest.spyOn(internals(made.service), 'aiNormalizeBidOpeningTime').mockImplementation(async (t) => t);
      jest.spyOn(internals(made.service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
      inMemoryRow(made.prisma, { projectOverview: null, bidOpeningTime: null });
      return { ...made, extract };
    };

    it('上传自动提取：取文调用带 60000 的窗口，交给统一提取服务的是前 60000 字（默认的 8000 字看不到概况章；60000 字之外的不送）', async () => {
      const { service, extract } = armUpload();
      const readText = jest.spyOn(internals(service), 'extractFileText');

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      // 第 4 个参数就是窗口；不传是 extractFileText 的默认值 8000
      expect(readText).toHaveBeenCalledWith('/tmp/x.pdf', 'application/pdf', '谈判文件.pdf', WINDOW);
      // 与「前 60000 字」逐字相同（比布尔值：直接比对两段长正文，失败时的差异没法读）
      const sent = extract.mock.calls[0][0];
      expect(sent.length).toBe(WINDOW);
      expect(sent === LONG_TENDER.slice(0, WINDOW)).toBe(true);
      expect(sent).toContain(IN_WINDOW_MARK);
      expect(sent).not.toContain(OUT_OF_WINDOW_MARK);
    });

    it('文字层稀疏、走识别兜底的文书（扫描件）同样截到 60000 字', async () => {
      const { service, documentParser, extract } = armUpload();
      documentParser.parse.mockResolvedValue(''); // 文字层为空 → 识别兜底
      documentParser.parseWithOcr.mockResolvedValue(LONG_TENDER);

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(documentParser.parseWithOcr).toHaveBeenCalledTimes(1);
      const sent = extract.mock.calls[0][0];
      expect(sent.length).toBe(WINDOW);
      expect(sent === LONG_TENDER.slice(0, WINDOW)).toBe(true);
      expect(sent).toContain(IN_WINDOW_MARK);
      expect(sent).not.toContain(OUT_OF_WINDOW_MARK);
    });

    it('回写进文本缓存的也是放大后的正文——缓存是「AI 提取」按钮与「核对供应商」的正文来源', async () => {
      const { service, prisma, writeFileMock } = armUpload();
      prisma.attachment.findUnique.mockResolvedValue({ projectManagementStage: { attachments: [{ id: 'att-1', fileName: '谈判文件.pdf', createdAt: new Date('2026-11-01T00:00:00Z') }] } });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      expect(writeFileMock).toHaveBeenCalledTimes(1);
      const [path, cached, encoding] = writeFileMock.mock.calls[0];
      expect(path).toBe(tenderTextCachePathFor('pm-01'));
      expect(encoding).toBe('utf8');
      expect(cached === LONG_TENDER.slice(0, WINDOW)).toBe(true);
    });

    it('上传后点「AI 提取」：按钮读的就是这份缓存，交给模型的同样是前 60000 字（不回到 8000），也不重新解析文档', async () => {
      const { service, prisma, documentParser, extract, writeFileMock } = armUpload();
      prisma.attachment.findUnique.mockResolvedValue({ projectManagementStage: { attachments: [{ id: 'att-1', fileName: '谈判文件.pdf', createdAt: new Date('2026-11-01T00:00:00Z') }] } });

      await service.extractStageAttachmentFields('pm-01', 'TENDER_DOCUMENT', FILE('谈判文件.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

      // 上传那一段写进缓存的正文
      const [, cached] = writeFileMock.mock.calls.find(([path]) => String(path) === tenderTextCachePathFor('pm-01')) as [string, string];
      expect(cached === LONG_TENDER.slice(0, WINDOW)).toBe(true);

      // 按钮那一次读缓存：拿到上传时写进去的正文（设在上传之后——上传那一段自己也读一次文件，设早了会被它用掉）
      readFileMock.mockResolvedValueOnce(cached);
      await service.extractTenderFields('pm-01');

      expect(readFileMock).toHaveBeenCalledWith(tenderTextCachePathFor('pm-01'), 'utf8');
      expect(documentParser.parse).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledTimes(2);
      const sent = extract.mock.calls[1][0];
      expect(sent === cached).toBe(true);
      expect(sent.length).toBe(WINDOW);
      expect(sent).toContain(IN_WINDOW_MARK);
    });

    // fs 替身是模块级的：组里的用例给 readFile 设过一次性的回值，用完还原成模块级的默认实现（成功、无返回值）。
    // 先 reset 再设回默认——只设默认的话，用例中途失败时没用掉的那次一次性回值会留给下一个用例
    afterEach(() => {
      readFileMock.mockReset();
      (readFileMock as jest.Mock).mockResolvedValue(undefined);
    });
  });

  // —— 以下是简报之外补的用例：另外三段提取的写入同样改走了条件写入器 ——

  it('定标审批表：投标单位、中标人经条件写入落库，并回传库里的提取信息（取值走统一提取服务，见下方「走 AI」一组）', async () => {
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      biddingUnits: { value: '甲公司、乙公司', provenance: 'verbatim', quote: '投标单位：甲公司、乙公司' },
      awardedSupplier: { value: '中标供应商A', provenance: 'verbatim', quote: '中标单位：中标供应商A' },
    });
    inMemoryRow(prisma, { biddingUnits: null, awardedSupplier: null });
    const r = await service.extractStageAttachmentFields('pm-01', 'AWARD_DECISION', FILE('定标审批表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-01' },
      data: { biddingUnits: '甲公司、乙公司', awardedSupplier: '中标供应商A' },
    });
    expect(r.extractedInfo).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: '中标供应商A' });
  });

  it('立项申请表：项目尚未登记立项时间 → 回填（落本地零点）', async () => {
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    // 立项时间的提取不在本用例的考察范围：只给统一提取服务的结果
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      initiationDate: { value: '2026-03-18', provenance: 'verbatim', quote: '日期 2026-03-18' },
    });
    inMemoryRow(prisma, { initiationDate: null });
    await service.extractStageAttachmentFields('pm-01', 'INITIATION', FILE('立项申请表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-01' },
      data: { initiationDate: new Date('2026-03-18T00:00:00') },
    });
  });

  it('立项申请表：项目已登记立项时间 → 不覆盖（仅空值回填）', async () => {
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      initiationDate: { value: '2026-03-18', provenance: 'verbatim', quote: '日期 2026-03-18' },
    });
    inMemoryRow(prisma, { initiationDate: new Date('2026-03-01T00:00:00') });
    await service.extractStageAttachmentFields('pm-01', 'INITIATION', FILE('立项申请表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    // 已登记就不白跑：正文不取、模型不调
    expect(documentParser.parse).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });

  describe('立项时间回填走 AI（2026-12-29 AI 权威化 #2：INITIATION 步骤补传附件）', () => {
    const run = (
      made: ReturnType<typeof makeService>,
      entry: Partial<ExtractedFieldValue> | 'reject' = {},
      row: Record<string, unknown> = { initiationDate: null },
    ) => {
      made.documentParser.parse.mockResolvedValue(TEXT);
      const extract =
        entry === 'reject'
          ? jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockRejectedValue(new Error('boom'))
          : jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
              initiationDate: { value: null, provenance: 'none', ...entry },
            });
      inMemoryRow(made.prisma, row);
      return extract;
    };
    const upload = (made: ReturnType<typeof makeService>) =>
      made.service.extractStageAttachmentFields('pm-01', 'INITIATION', FILE('立项申请表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });

    it('提取走统一提取服务：只提立项日期一个字段，正文取自附件，上下文与超时同向导端点', async () => {
      const made = makeService();
      const extract = run(made);

      await upload(made);

      expect(extract).toHaveBeenCalledTimes(1);
      expect(extract.mock.calls[0][0]).toBe(TEXT);
      expect(extract.mock.calls[0][1]).toMatchObject([{ name: 'initiationDate', type: 'date' }]);
      expect(extract.mock.calls[0][1]).toHaveLength(1);
      // 取的就是立项字段集里那一条规格，不另抄一份
      expect(extract.mock.calls[0][1][0]).toEqual(INITIATION_FIELD_SPECS.find((s) => s.name === 'initiationDate'));
      expect(extract.mock.calls[0][2]).toEqual({ context: '立项申请表', timeoutMs: 120_000 });
    });

    it('AI 未取到立项时间 → 不回填、不写库', async () => {
      const made = makeService();
      run(made);

      await expect(upload(made)).resolves.toBeDefined();

      expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
    });

    it('模型给的值夹着别的字（统一提取服务只保证含一个可解析的年月日）→ 只取年月日回填', async () => {
      const made = makeService();
      run(made, { value: '工期 30 天，2026年7月5日 开工', provenance: 'verbatim', quote: '工期 30 天，2026年7月5日 开工' });

      await upload(made);

      expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({
        where: { id: 'pm-01' },
        data: { initiationDate: new Date('2026-07-05T00:00:00') },
      });
    });

    it.each(['2026年13月40日', '2026-02-30', '二〇二六年七月五日'])('年月日不是日历上的一天或取不出数字日期（%s）→ 不回填', async (value) => {
      const made = makeService();
      run(made, { value, provenance: 'normalized', note: '归一' });

      await upload(made);

      expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
    });

    it('统一提取服务抛错（它承诺不抛，这是契约之外的情形）→ 不回填，上传不报错', async () => {
      const made = makeService();
      run(made, 'reject');
      const warnings: string[] = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });

      await expect(upload(made)).resolves.toBeDefined();

      expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
      expect(warnings.some((w) => w.includes('立项时间') && w.includes('boom'))).toBe(true);
    });

    it('空正文：统一提取服务不调模型，不回填', async () => {
      const made = makeService();
      made.documentParser.parse.mockResolvedValue('');
      made.documentParser.parseWithOcr.mockResolvedValue('');
      const extract = jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi');
      inMemoryRow(made.prisma, { initiationDate: null });

      await upload(made);

      expect(extract).toHaveBeenCalledWith('', expect.any(Array), expect.anything());
      expect(made.extractLlm.chatJson).not.toHaveBeenCalled();
      expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
    });

    it('回传的立项时间是库里那一天：按本地日期出，不按 UTC 截（+08:00 宿主上本地零点存值曾回显成前一天）', async () => {
      // 改进程时区再还原：与公告 sunshine-change-push 等用例同一个做法
      const setTz = require('node:vm').runInThisContext as (code: string) => unknown;
      const origTz = setTz('process.env.TZ') as string | undefined;
      try {
        for (const tz of ['Asia/Shanghai', 'UTC']) {
          setTz(`process.env.TZ = ${JSON.stringify(tz)}`);
          const made = makeService();
          run(made, { value: '2026-03-18', provenance: 'verbatim', quote: '日期 2026-03-18' });

          const r = await upload(made);

          // 存进去的是本地零点 2026-03-18T00:00:00，回传给页面的也得是 3 月 18 日
          expect(r.extractedInfo?.initiationDate).toBe('2026-03-18');
        }
      } finally {
        setTz(origTz === undefined ? 'delete process.env.TZ' : `process.env.TZ = ${JSON.stringify(origTz)}`);
      }
    });

    describe('出处留痕（provenance）', () => {
      const ENTRY = { value: '2026-03-18', provenance: 'verbatim', quote: '日期 2026-03-18' } as const;
      type Made = ReturnType<typeof makeService>;
      const lastStored = (made: Made) =>
        JSON.parse(made.provenanceWrites[made.provenanceWrites.length - 1] ?? 'null') as { extractedFields: Record<string, Record<string, unknown>> };

      it('回填成功后落一条：写进项目那一行，条目带 provenance、quote、提示词版本、实际模型名与留痕时刻', async () => {
        const made = makeService();
        run(made, ENTRY);
        const logs: string[] = [];
        jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });

        await upload(made);

        expect(logs).toContain('[INITIATION] 从 立项申请表.pdf 提取立项时间 2026-03-18 已回填项目基本信息');
        expect(made.prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: 'pmi:ai-provenance:pm-01' } });
        // 库里还没有这个项目的留痕：建一行（不走更新），值就是这一条
        expect(made.prisma.systemConfig.create).toHaveBeenCalledWith({ data: { key: 'pmi:ai-provenance:pm-01', value: expect.any(String) } });
        expect(made.prisma.systemConfig.updateMany).not.toHaveBeenCalled();
        const payload = lastStored(made);
        expect(payload.extractedFields).toEqual({
          INITIATION: {
            initiationDate: {
              provenance: 'verbatim',
              quote: '日期 2026-03-18',
              promptVersion: EXTRACTION_PROMPT_VERSION,
              model: 'stub-model',
              at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
            },
          },
        });
      });

      const storedEntry = (made: Made) => lastStored(made).extractedFields.INITIATION.initiationDate as Record<string, unknown>;
      it('取不到实际用的模型名：退到环境变量里的模型名；都没有时条目不带 model 键（不写死一个模型名）', async () => {
        // 这一分支读进程环境：先把变量拿掉、出去时还原（本机与 CI 的 .env 不同）
        const prev = process.env.DEEPSEEK_MODEL;
        delete process.env.DEEPSEEK_MODEL;
        try {
          const bare = makeService({ llm: { getModel: () => null } });
          run(bare, ENTRY);
          await upload(bare);
          expect(storedEntry(bare)).not.toHaveProperty('model');

          process.env.DEEPSEEK_MODEL = '环境里的模型';
          const fromEnv = makeService({ llm: { getModel: () => null } });
          run(fromEnv, ENTRY);
          await upload(fromEnv);
          expect(storedEntry(fromEnv).model).toBe('环境里的模型');
        } finally {
          if (prev === undefined) delete process.env.DEEPSEEK_MODEL;
          else process.env.DEEPSEEK_MODEL = prev;
        }
      });

      it('归一、构建的值带的是 note，照样留痕', async () => {
        const made = makeService();
        run(made, { value: '2026年3月18日', provenance: 'normalized', note: '「2026.3.18」补全成规范日期' });

        await upload(made);

        expect(lastStored(made).extractedFields.INITIATION.initiationDate).toMatchObject({
          provenance: 'normalized',
          note: '「2026.3.18」补全成规范日期',
          promptVersion: EXTRACTION_PROMPT_VERSION,
        });
      });

      it('已有留痕（别的阶段、本阶段别的字段）原样保留，只并入立项日期', async () => {
        const made = makeService();
        const other = { provenance: 'verbatim', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' };
        made.prisma.systemConfig.findUnique.mockResolvedValue({
          key: 'pmi:ai-provenance:pm-01',
          value: JSON.stringify({ extractedFields: { AWARD_DECISION: { biddingUnits: other }, INITIATION: { requesterName: other } } }),
        });
        run(made, ENTRY);

        await upload(made);

        // 已有那一行：带着读到的旧值做条件更新
        const rowValue = JSON.stringify({ extractedFields: { AWARD_DECISION: { biddingUnits: other }, INITIATION: { requesterName: other } } });
        expect(made.prisma.systemConfig.updateMany).toHaveBeenCalledWith({ where: { key: 'pmi:ai-provenance:pm-01', value: rowValue }, data: { value: expect.any(String) } });
        expect(made.prisma.systemConfig.create).not.toHaveBeenCalled();
        const { extractedFields } = lastStored(made);
        expect(extractedFields.AWARD_DECISION).toEqual({ biddingUnits: other });
        expect(extractedFields.INITIATION).toEqual({
          requesterName: other,
          initiationDate: { provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: expect.any(String) },
        });
      });

      it.each(['人工登记了立项时间', '附件已被删除', '项目已归档'] as const)('条件写入挡下（识别期间%s）→ 库里的值不是这一次提取的，不留痕、也不记「已回填」', async (how) => {
        const made = makeService();
        const row = inMemoryRow(made.prisma, { initiationDate: null });
        made.documentParser.parse.mockResolvedValue(TEXT);
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
          // 提取期间发生的变化：条件写入器拍完基线之后才改，挡得住
          if (how === '人工登记了立项时间') row.initiationDate = new Date('2026-03-01T00:00:00');
          if (how === '项目已归档') row.status = 'ARCHIVED';
          return { initiationDate: { ...ENTRY } };
        });
        if (how === '附件已被删除') made.prisma.attachment.findUnique.mockResolvedValue(null);
        const logs: string[] = [];
        jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });

        await upload(made);

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
        expect(logs.some((l) => l.includes('已回填项目基本信息'))).toBe(false);
      });

      it.each([
        ['未取到', { value: null, provenance: 'none' } as const],
        ['年月日不是日历上的一天', { value: '2026年13月40日', provenance: 'normalized', note: '归一' } as const],
      ])('AI %s → 没有回填，也就不留痕', async (_label, entry) => {
        const made = makeService();
        run(made, entry);

        await upload(made);

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
      });

      it('留痕写失败只告警：立项时间照常回填，上传不报错，也不被记成「没回填」', async () => {
        const made = makeService();
        made.prisma.systemConfig.create.mockRejectedValue(new Error('db down'));
        run(made, ENTRY);
        const warnings: string[] = [];
        jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });

        await expect(upload(made)).resolves.toBeDefined();

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({
          where: { id: 'pm-01' },
          data: { initiationDate: new Date('2026-03-18T00:00:00') },
        });
        expect(warnings.some((w) => w.includes('出处留痕写入失败') && w.includes('db down'))).toBe(true);
        expect(warnings.some((w) => w.includes('本次不回填'))).toBe(false);
      });
    });
  });

  describe('定标/开标评标、专家抽取走 AI（2026-12-29 AI 权威化 #3–#6：阶段附件提取）', () => {
    type Made = ReturnType<typeof makeService>;
    type Entries = Record<string, Partial<ExtractedFieldValue>>;
    const BIDDERS = { value: '甲公司、乙公司', provenance: 'verbatim', quote: '投标单位：甲公司、乙公司' } as const;
    const WINNER = { value: '甲公司', provenance: 'verbatim', quote: '中标单位：甲公司' } as const;
    const EXPERTS = {
      value: '张三|某设计院|测绘|高级工程师|正选\n李四|某工程局|水利|工程师|候补',
      provenance: 'verbatim',
      quote: '张三 某设计院 测绘 高级工程师;\n李四 某工程局 水利 工程师;',
    } as const;
    /** 落库条目里的留痕时刻（ISO） */
    const STORED_AT = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const NOT_FOUND: ExtractedFieldValue = { value: null, provenance: 'none' };

    /** 让统一提取服务按 entries 回：这次调用要提的字段里，没给的一律按未取到。
     *  project 是项目行一开始的样子（投标单位、中标人、专家名单都空，可覆盖） */
    const run = (made: Made, entries: Entries | 'reject', row: Record<string, unknown> = {}) => {
      made.documentParser.parse.mockResolvedValue(TEXT);
      const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null, expertInfo: null, ...row });
      const extract =
        entries === 'reject'
          ? jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockRejectedValue(new Error('boom'))
          : jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async (_text, specs) =>
              Object.fromEntries(specs.map((s) => [s.name, entries[s.name] ?? NOT_FOUND])) as Record<string, ExtractedFieldValue>);
      return { extract, project };
    };
    const upload = (made: Made, stageKey: string, fileName: string) =>
      made.service.extractStageAttachmentFields('pm-01', stageKey, FILE(fileName), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    /** 出处留痕最后一次写进去的载荷（建行与条件更新都算） */
    const lastStored = (made: Made) =>
      JSON.parse(made.provenanceWrites[made.provenanceWrites.length - 1] ?? 'null') as {
        extractedFields: Record<string, Record<string, Record<string, unknown>>>;
      };
    const collectLogs = () => {
      const lines: string[] = [];
      jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
      return lines;
    };
    const collectWarnings = () => {
      const lines: string[] = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
      return lines;
    };

    describe('字段集', () => {
      it('定标、开标评标共用一份：投标单位与中标人两个字段，字段名就是项目基本信息的列名，都是名称类', () => {
        expect(AWARD_FIELD_SPECS.map((s) => [s.name, s.type, s.label])).toEqual([
          ['biddingUnits', 'string', '投标人'],
          ['awardedSupplier', 'string', '中标人'],
        ]);
      });

      it('专家抽取：只有专家名单一个字段，成段类型', () => {
        expect(EXPERT_FIELD_SPECS.map((s) => [s.name, s.type, s.label])).toEqual([['expertInfo', 'text', '评标专家名单']]);
      });

      it('字段集里的字段名都是条件写入器认的列——写成别的名字，取到了也写不进去', () => {
        for (const spec of [...AWARD_FIELD_SPECS, ...EXPERT_FIELD_SPECS]) {
          expect(EXTRACTED_FIELD_KEYS).toContain(spec.name);
        }
      });

      it('投标单位的要点带着落库格式：只写单位名称、顿号分隔，不带序号与报价（台账与驾驶舱按顿号数家数）', () => {
        const hint = AWARD_FIELD_SPECS.find((s) => s.name === 'biddingUnits')?.hint ?? '';
        for (const word of ['顿号分隔', '不带序号', '报价', '采购人', '填 null']) expect(hint).toContain(word);
      });

      it('投标单位的要点：不再是整份名单的文书不算有——附件不按文件名挑，后上传的值生效，只提到一两家的文书写成名单会顶掉提齐的那份', () => {
        const hint = AWARD_FIELD_SPECS.find((s) => s.name === 'biddingUnits')?.hint ?? '';
        for (const word of ['全部投标单位的名单', '只提到其中一两家', '不要只写提到的那几家']) expect(hint).toContain(word);
      });

      it('中标人的要点：没有定标与推荐结论时不按报价、得分推定（开标评标完成前「中标单位」恒空）', () => {
        const hint = AWARD_FIELD_SPECS.find((s) => s.name === 'awardedSupplier')?.hint ?? '';
        for (const word of ['排名第一的中标候选人', '填 null', '自行推定', '采购人']) expect(hint).toContain(word);
      });

      it('专家名单的要点带着落库格式：一位专家一行「姓名|公司|专业|职称|角色」——名单表、归档说明、名册快照都按它拆', () => {
        const hint = EXPERT_FIELD_SPECS[0].hint ?? '';
        for (const word of ['姓名|公司|专业|职称|角色', '一位专家一行', '五项与竖线都保留', '不换行']) expect(hint).toContain(word);
      });

      it('专家名单的要点与平台名册口径对齐（照真模型冒烟补的两句）：职工代表记需求方代表、已移出名册的不列；出处标注写明归一与推断的分界', () => {
        const hint = EXPERT_FIELD_SPECS[0].hint ?? '';
        for (const word of ['职工代表', '需求方代表', '已移出名册', 'provenance 用 normalized', '整个字段用 inferred']) expect(hint).toContain(word);
      });
    });

    describe('定标、开标评标', () => {
      it('定标审批表：一次调用提齐投标单位与中标人，一次写入并回传库里的提取信息', async () => {
        const made = makeService();
        const { extract, project } = run(made, { biddingUnits: BIDDERS, awardedSupplier: WINNER });

        const r = await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(extract).toHaveBeenCalledTimes(1);
        expect(extract.mock.calls[0][0]).toBe(TEXT);
        expect(extract.mock.calls[0][1]).toEqual(AWARD_FIELD_SPECS);
        expect(extract.mock.calls[0][2]).toEqual({ context: '阶段 AWARD_DECISION，文件名 定标审批表.pdf', timeoutMs: 120_000 });
        // 两个字段一次写入——不再是「先投标单位、后中标人」两段
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({
          where: { id: 'pm-01' },
          data: { biddingUnits: '甲公司、乙公司', awardedSupplier: '甲公司' },
        });
        expect(project).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: '甲公司' });
        expect(r.extractedInfo).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: '甲公司' });
      });

      it.each([
        ['AWARD_DECISION', '中标通知书.pdf'],
        ['AWARD_DECISION', '供方确认表.pdf'],
        ['AWARD_DECISION', '附件1.pdf'],
        ['BID_EVALUATION', '评标报告.pdf'],
        ['BID_EVALUATION', '开标记录.pdf'],
        ['BID_EVALUATION', '评分汇总表.pdf'],
      ])('不看文件名：%s 上传「%s」同样提这两个字段——文件名只进上下文，这份文件里有没有交给模型判断', async (stageKey, fileName) => {
        const made = makeService();
        const { extract } = run(made, { biddingUnits: BIDDERS });

        await upload(made, stageKey, fileName);

        expect(extract).toHaveBeenCalledTimes(1);
        expect(extract.mock.calls[0][1]).toEqual(AWARD_FIELD_SPECS);
        expect(extract.mock.calls[0][2]).toEqual({ context: `阶段 ${stageKey}，文件名 ${fileName}`, timeoutMs: 120_000 });
      });

      it('上下文里的文件名是归一后的（扩展名大写也归成小写）', async () => {
        const made = makeService();
        const { extract } = run(made, { biddingUnits: BIDDERS });

        await upload(made, 'AWARD_DECISION', '定标审批表.PDF');

        expect(extract.mock.calls[0][2]).toEqual({ context: '阶段 AWARD_DECISION，文件名 定标审批表.pdf', timeoutMs: 120_000 });
      });

      it('只取到一个字段 → 只写这一个', async () => {
        const made = makeService();
        const { project } = run(made, { awardedSupplier: WINNER });

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { awardedSupplier: '甲公司' } });
        expect(project).toMatchObject({ biddingUnits: null, awardedSupplier: '甲公司' });
      });

      it('AI 一个字段都没取到 → 不写库、不留痕、不告警，上传照常成功', async () => {
        const made = makeService();
        const { extract } = run(made, {});
        const warnings = collectWarnings();

        await expect(upload(made, 'AWARD_DECISION', '定标审批表.pdf')).resolves.toEqual({
          extractedInfo: expect.objectContaining({ biddingUnits: null, awardedSupplier: null }),
        });

        expect(extract).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        // 不碰库：项目行只在任务开始（拍基线）与结束时各读一次，条件写入器的写前复读、附件核对都不发生
        expect(made.prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(2);
        expect(made.prisma.attachment.findUnique).not.toHaveBeenCalled();
        expect(made.prisma.systemConfig.findUnique).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
        expect(warnings).toEqual([]);
      });

      it('统一提取服务抛错（它承诺不抛，这是契约之外的情形）→ 不写库、不留痕，告警，上传不报错', async () => {
        const made = makeService();
        run(made, 'reject');
        const warnings = collectWarnings();

        await expect(upload(made, 'BID_EVALUATION', '评标报告.pdf')).resolves.toBeDefined();

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
        expect(warnings.filter((w) => w.includes('boom'))).toEqual(['[BID_EVALUATION] 附件字段提取出错，本次不写入：boom']);
      });

      it('写入出错 → 告警，不抛给调用方（上传照常成功），也不留痕', async () => {
        const made = makeService();
        run(made, { biddingUnits: BIDDERS, awardedSupplier: WINNER });
        made.prisma.projectManagementItem.update.mockRejectedValue(new Error('db down'));
        const warnings = collectWarnings();

        await expect(upload(made, 'AWARD_DECISION', '定标审批表.pdf')).resolves.toBeDefined();

        expect(warnings.filter((w) => w.includes('db down'))).toEqual(['[AWARD_DECISION] 附件字段提取出错，本次不写入：db down']);
        expect(made.provenanceWrites).toEqual([]);
      });

      it('别的步骤上传同类文件不提这两个字段', async () => {
        // 合同步骤的字段集另有其份（CONTRACT_FIELD_SPECS，下方合同一组）：桩按调用时的字段集回未取到
        const made = makeService();
        const { extract } = run(made, { biddingUnits: BIDDERS, awardedSupplier: WINNER });

        await upload(made, 'PUBLIC_ANNOUNCEMENT', '定标审批表.pdf');
        await upload(made, 'CONTRACT', '中标通知书.pdf');

        // 两个步骤都没用定标/开标评标的字段集提投标单位与中标人（合同那次提的是合同四字段）
        expect(extract).not.toHaveBeenCalledWith(expect.anything(), AWARD_FIELD_SPECS, expect.anything());
      });
    });

    describe('专家抽取', () => {
      it('抽取结果单：走统一提取服务只提专家名单，写入并回传', async () => {
        const made = makeService();
        const { extract, project } = run(made, { expertInfo: EXPERTS });

        const r = await upload(made, 'EXPERT_SELECTION', '专家抽取结果单.pdf');

        expect(extract).toHaveBeenCalledTimes(1);
        expect(extract.mock.calls[0][0]).toBe(TEXT);
        expect(extract.mock.calls[0][1]).toEqual(EXPERT_FIELD_SPECS);
        expect(extract.mock.calls[0][2]).toEqual({ context: '抽取结果单，文件名 专家抽取结果单.pdf', timeoutMs: 120_000 });
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { expertInfo: EXPERTS.value } });
        expect(project.expertInfo).toBe(EXPERTS.value);
        expect(r.extractedInfo).toMatchObject({ expertInfo: EXPERTS.value });
      });

      it.each(['专家名单.pdf', '抽取记录.pdf', '专家确认情况.pdf'])('文件名不含「抽取结果」（%s）→ 跳过：不取文、不调模型、不写库', async (fileName) => {
        const made = makeService();
        const { extract } = run(made, { expertInfo: EXPERTS });

        await expect(upload(made, 'EXPERT_SELECTION', fileName)).resolves.toBeDefined();

        expect(made.documentParser.parse).not.toHaveBeenCalled();
        expect(made.documentParser.parseWithOcr).not.toHaveBeenCalled();
        expect(extract).not.toHaveBeenCalled();
        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
      });

      it.each(['抽取结果单.pdf', '抽取结果.pdf', '补抽抽取结果（第二轮）.pdf'])('文件名含「抽取结果」（%s）就提', async (fileName) => {
        const made = makeService();
        const { extract } = run(made, { expertInfo: EXPERTS });

        await upload(made, 'EXPERT_SELECTION', fileName);

        expect(extract).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { expertInfo: EXPERTS.value } });
      });

      it('AI 未取到专家名单 → 不写库、不留痕、不告警，上传照常成功', async () => {
        const made = makeService();
        const { extract } = run(made, {});
        const warnings = collectWarnings();

        await expect(upload(made, 'EXPERT_SELECTION', '专家抽取结果单.pdf')).resolves.toEqual({
          extractedInfo: expect.objectContaining({ expertInfo: null }),
        });

        expect(extract).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(2);
        expect(made.prisma.attachment.findUnique).not.toHaveBeenCalled();
        expect(made.prisma.systemConfig.findUnique).not.toHaveBeenCalled();
        expect(warnings).toEqual([]);
      });

      it('统一提取服务抛错（契约之外的情形）→ 不写库、不留痕，告警，上传不报错', async () => {
        const made = makeService();
        run(made, 'reject');
        const warnings = collectWarnings();

        await expect(upload(made, 'EXPERT_SELECTION', '专家抽取结果单.pdf')).resolves.toBeDefined();

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
        expect(warnings.filter((w) => w.includes('boom'))).toEqual(['[EXPERT_SELECTION] 附件字段提取出错，本次不写入：boom']);
      });
    });

    describe('中标人只提不写（2026-12-30 裁定 3：写不写看文书类型）', () => {
      // 2026-10-16 用户收口的合法写入时点 = 评标结果回写 / 定标审批表 / 中标通知书 / 合同附件——评标报告不在列。
      // 评标报告、评分表、开标记录里排名第一的候选人是候选，不是定标事实（后面可能改标、废标、并列）。
      // 收口清单是文书类型、不是步骤：开标评标步骤一律只提不写；定标步骤也只有定标审批表、中标通知书
      // （按文件名认，与正则时期同一组词：定标/审批表/中标/通知书）才写，别的文书同样只提不写。
      const BOTH = { biddingUnits: BIDDERS, awardedSupplier: WINNER } as const;
      const candidateWarn = (file: string) => `[BID_EVALUATION] 评标阶段文书不写中标人（项目 pm-01，文件 ${file}）：已提取候选 甲公司（verbatim）`;
      const otherDocumentWarn = (file: string) => `[AWARD_DECISION] 定标步骤只有定标审批表、中标通知书才写中标人（项目 pm-01，文件 ${file}）：已提取候选 甲公司（verbatim）`;
      const CANDIDATE_WARN = candidateWarn('评标报告.pdf');
      const OTHER_DOCUMENT_WARN = otherDocumentWarn('澄清函.pdf');

      it('定标步骤上传澄清函取到候选 → 投标单位写入，中标人不写，告警一条', async () => {
        const made = makeService();
        const { project } = run(made, BOTH);
        const warnings = collectWarnings();

        await upload(made, 'AWARD_DECISION', '澄清函.pdf');

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { biddingUnits: '甲公司、乙公司' } });
        expect(project).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: null });
        expect(warnings).toEqual([OTHER_DOCUMENT_WARN]);
        // 留痕照常：候选的条目记在定标场景下，带 applied: false
        expect(lastStored(made).extractedFields.AWARD_DECISION.awardedSupplier).toStrictEqual({
          provenance: 'verbatim', quote: '中标单位：甲公司', promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: STORED_AT, applied: false,
        });
      });

      it.each([
        '定标审批表.pdf', // 定标、审批表
        '定标结果.pdf', // 只命中「定标」
        '项目审批表.pdf', // 只命中「审批表」
        '中标通知书.pdf', // 中标、通知书
        '中标结果公告.pdf', // 只命中「中标」
        '成交通知书.pdf', // 只命中「通知书」
      ])('定标步骤的定标审批表、中标通知书（%s）：中标人照写，不告警', async (fileName) => {
        const made = makeService();
        run(made, BOTH);
        const warnings = collectWarnings();

        await upload(made, 'AWARD_DECISION', fileName);

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({
          where: { id: 'pm-01' },
          data: { biddingUnits: '甲公司、乙公司', awardedSupplier: '甲公司' },
        });
        expect(warnings).toEqual([]);
      });

      it.each(['供方确认表.pdf', '评标报告.pdf', '扫描件_20261230_001.pdf'])('定标步骤的其它文书（%s）：同样只提不写', async (fileName) => {
        const made = makeService();
        const { project } = run(made, BOTH);
        const warnings = collectWarnings();

        await upload(made, 'AWARD_DECISION', fileName);

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { biddingUnits: '甲公司、乙公司' } });
        expect(project.awardedSupplier).toBeNull();
        expect(warnings).toEqual([otherDocumentWarn(fileName)]);
      });

      it('定标步骤已登记过中标人 → 上传别的文书时原值不动', async () => {
        const made = makeService();
        const { project } = run(made, BOTH, { awardedSupplier: '评标结果回写的中标人' });

        await upload(made, 'AWARD_DECISION', '澄清函.pdf');

        expect(project).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: '评标结果回写的中标人' });
      });

      it('评标报告：两个字段仍在同一次调用里提；投标单位写入，中标人只提不写，告警一条', async () => {
        const made = makeService();
        const { extract, project } = run(made, BOTH);
        const warnings = collectWarnings();

        const r = await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(extract).toHaveBeenCalledTimes(1);
        expect(extract.mock.calls[0][1]).toEqual(AWARD_FIELD_SPECS);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { biddingUnits: '甲公司、乙公司' } });
        expect(project).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: null });
        expect(r.extractedInfo).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: null });
        expect(warnings).toEqual([CANDIDATE_WARN]);
      });

      it.each(['开标记录.pdf', '评分汇总表.pdf', '中标通知书.pdf', '定标审批表.pdf'])('开标评标步骤的其它文书（%s）同样只提不写——这一步一律不写，哪怕文件名是定标审批表、中标通知书', async (fileName) => {
        const made = makeService();
        const { project } = run(made, BOTH);
        const warnings = collectWarnings();

        await upload(made, 'BID_EVALUATION', fileName);

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { biddingUnits: '甲公司、乙公司' } });
        expect(project.awardedSupplier).toBeNull();
        expect(warnings).toEqual([candidateWarn(fileName)]);
      });

      it('项目已登记过中标人（评标结果回写或人工登记）→ 原值不动', async () => {
        const made = makeService();
        const { project } = run(made, BOTH, { awardedSupplier: '系统回写的中标人' });

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(project).toMatchObject({ biddingUnits: '甲公司、乙公司', awardedSupplier: '系统回写的中标人' });
      });

      it('只提不写也留痕：中标人的条目带 applied: false（记的是提取事实），写进去的投标单位条目不带这个键', async () => {
        const made = makeService();
        run(made, BOTH);

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        const scenes = lastStored(made).extractedFields;
        expect(Object.keys(scenes)).toEqual(['BID_EVALUATION']);
        expect(scenes.BID_EVALUATION).toStrictEqual({
          biddingUnits: { provenance: 'verbatim', quote: '投标单位：甲公司、乙公司', promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: STORED_AT },
          awardedSupplier: { provenance: 'verbatim', quote: '中标单位：甲公司', promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: STORED_AT, applied: false },
        });
      });

      it('候选是构建出来的：照样只提不写，告警与条目里都带着出处', async () => {
        const made = makeService();
        run(made, { awardedSupplier: { value: '甲公司', provenance: 'inferred', note: '名单被扫描件截断，按得分的文字描述推定' } });
        const warnings = collectWarnings();

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(warnings).toEqual(['[BID_EVALUATION] 评标阶段文书不写中标人（项目 pm-01，文件 评标报告.pdf）：已提取候选 甲公司（inferred）']);
        expect(lastStored(made).extractedFields.BID_EVALUATION.awardedSupplier).toStrictEqual({
          provenance: 'inferred',
          note: '名单被扫描件截断，按得分的文字描述推定',
          promptVersion: EXTRACTION_PROMPT_VERSION,
          model: 'stub-model',
          at: STORED_AT,
          applied: false,
        });
      });

      it('只取到候选、没取到投标单位 → 不碰条件写入器（不读库），照样留痕、告警', async () => {
        const made = makeService();
        run(made, { awardedSupplier: WINNER });
        const warnings = collectWarnings();

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(2);
        expect(made.prisma.attachment.findUnique).not.toHaveBeenCalled();
        expect(Object.keys(lastStored(made).extractedFields.BID_EVALUATION)).toEqual(['awardedSupplier']);
        expect(warnings).toEqual([CANDIDATE_WARN]);
      });

      it('候选值带换行、超长：告警里压成一行并截到 40 字（与其它告警同款）', async () => {
        const made = makeService();
        const longCandidate = {
          value: '甲建设有限公司、\n丙工程有限责任公司\n并列第一（报价相同，按采购文件确定为并列中标候选人）',
          provenance: 'inferred' as const,
          note: '两份评标报告推荐的第一名不一致',
        };
        run(made, { awardedSupplier: longCandidate });
        const warnings = collectWarnings();

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        const flat = longCandidate.value.replace(/\s+/g, ' ');
        expect(warnings).toEqual([
          `[BID_EVALUATION] 评标阶段文书不写中标人（项目 pm-01，文件 评标报告.pdf）：已提取候选 ${flat.slice(0, 40)}…（inferred）`,
        ]);
        expect(warnings[0]).not.toContain('\n');
      });

      it.each([
        ['压平后恰 41 字：超过 40，截', '甲'.repeat(41), `甲`.repeat(40) + '…'],
        ['压平后恰 40 字：不超过，不截', '乙'.repeat(40), '乙'.repeat(40)],
      ])('截长门槛在 40：%s', async (_label, value, expectedInWarning) => {
        const made = makeService();
        run(made, { awardedSupplier: { value, provenance: 'verbatim' as const, quote: '出处' } });
        const warnings = collectWarnings();

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(warnings).toEqual([
          `[BID_EVALUATION] 评标阶段文书不写中标人（项目 pm-01，文件 评标报告.pdf）：已提取候选 ${expectedInWarning}（verbatim）`,
        ]);
      });

      it('没取到候选（如只有报价的开标记录）→ 不告警、也不留这一条', async () => {
        const made = makeService();
        run(made, { biddingUnits: BIDDERS });
        const warnings = collectWarnings();

        await upload(made, 'BID_EVALUATION', '开标记录.pdf');

        expect(Object.keys(lastStored(made).extractedFields.BID_EVALUATION)).toEqual(['biddingUnits']);
        expect(warnings).toEqual([]);
      });

      it('日志里不把只提不写的候选说成「没有写入」——那是条件写入被挡的说法', async () => {
        const made = makeService();
        run(made, BOTH);
        const logs = collectLogs();

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(logs).toContain('[BID_EVALUATION] 从 评标报告.pdf 提取投标人已写入项目基本信息');
        expect(logs.filter((l) => l.includes('没有写入'))).toEqual([]);
      });

      it('投标单位被条件写入挡下时：只提不写的候选照旧告警，投标单位另记「没有写入」且不留痕（留痕只记写进去了的）', async () => {
        const made = makeService();
        made.documentParser.parse.mockResolvedValue(TEXT);
        const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null });
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
          project.biddingUnits = '人工登记的投标单位'; // 条件写入器拍完基线之后才改，挡得住
          return BOTH;
        });
        const warnings = collectWarnings();
        const logs = collectLogs();

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        expect(warnings).toEqual([CANDIDATE_WARN]);
        expect(logs).toContain('[BID_EVALUATION] 投标人取到了值但没有写入（项目 pm-01，文件 评标报告.pdf；识别期间被人工改过、附件已被删除或项目已不可变更）');
        // 留痕只记写进去了的：投标单位被挡下，场景里只剩候选那一条（条目形状见「只提不写也留痕」）
        expect(Object.keys(lastStored(made).extractedFields.BID_EVALUATION)).toEqual(['awardedSupplier']);
      });

      // 「定标步骤的定标审批表、中标通知书（定标审批表.pdf）：中标人照写，不告警」原先在这里另有
      // 一条逐字相同的用例（2026-12-30 复审 M-4），删并——上面 it.each 那一行就是同一份断言
    });

    describe('出处留痕', () => {
      it.each<[string, string, Entries]>([
        ['AWARD_DECISION', '定标审批表.pdf', { biddingUnits: BIDDERS, awardedSupplier: WINNER }],
        ['BID_EVALUATION', '评标报告.pdf', { biddingUnits: BIDDERS }],
        ['EXPERT_SELECTION', '专家抽取结果单.pdf', { expertInfo: EXPERTS }],
      ])('%s：写进去的字段各留一条，落在以阶段键为场景键的下面', async (stageKey, fileName, entries) => {
        const made = makeService();
        run(made, entries);

        await upload(made, stageKey, fileName);

        expect(made.prisma.systemConfig.findUnique).toHaveBeenCalledWith({ where: { key: 'pmi:ai-provenance:pm-01' } });
        const scenes = lastStored(made).extractedFields;
        expect(Object.keys(scenes)).toEqual([stageKey]);
        const scene = scenes[stageKey];
        expect(Object.keys(scene).sort()).toEqual(Object.keys(entries).sort());
        for (const [name, entry] of Object.entries(entries)) {
          expect(scene[name]).toEqual({ provenance: 'verbatim', quote: entry.quote, promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: STORED_AT });
        }
      });

      it('归一、构建的值照样写入并留痕，带的是 note', async () => {
        const made = makeService();
        // 扫描件把公司名拆断：模型按上下文接起来，标构建
        run(made, { awardedSupplier: { value: '甲公司', provenance: 'inferred', note: '原文「甲公 司」中间夹着页码，按上下文接起' } });

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { awardedSupplier: '甲公司' } });
        expect(lastStored(made).extractedFields.AWARD_DECISION.awardedSupplier).toStrictEqual({
          provenance: 'inferred',
          note: '原文「甲公 司」中间夹着页码，按上下文接起',
          promptVersion: EXTRACTION_PROMPT_VERSION,
          model: 'stub-model',
          at: expect.any(String),
        });
      });

      it('留痕只记真正写进去了的字段：识别期间投标单位被人工改过 → 只有中标人写进去了，也只留中标人', async () => {
        const made = makeService();
        made.documentParser.parse.mockResolvedValue(TEXT);
        const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null });
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
          // 提取期间发生的变化：条件写入器拍完基线之后才改，挡得住
          project.biddingUnits = '人工登记的投标单位';
          return { biddingUnits: BIDDERS, awardedSupplier: WINNER };
        });

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { awardedSupplier: '甲公司' } });
        expect(project).toMatchObject({ biddingUnits: '人工登记的投标单位', awardedSupplier: '甲公司' });
        expect(lastStored(made).extractedFields).toStrictEqual({
          AWARD_DECISION: { awardedSupplier: { provenance: 'verbatim', quote: '中标单位：甲公司', promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: expect.any(String) } },
        });
      });

      it.each([
        ['定标审批表的两个字段都被人工改过', 'AWARD_DECISION', '定标审批表.pdf'],
        ['抽取结果单的专家名单被人工改过', 'EXPERT_SELECTION', '专家抽取结果单.pdf'],
      ])('取到了值但一个字段都没写进去（识别期间%s）→ 不留痕', async (_how, stageKey, fileName) => {
        const made = makeService();
        made.documentParser.parse.mockResolvedValue(TEXT);
        const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null, expertInfo: null });
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async (_text, specs) => {
          // 条件写入器拍完基线之后才改，挡得住
          for (const { name } of specs) project[name] = '人工登记的值';
          return { biddingUnits: BIDDERS, awardedSupplier: WINNER, expertInfo: EXPERTS };
        });

        await upload(made, stageKey, fileName);

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.prisma.systemConfig.findUnique).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
      });

      it.each(['附件已被删除', '项目已归档'] as const)('一步都没写（识别期间%s）→ 不留痕', async (how) => {
        const made = makeService();
        made.documentParser.parse.mockResolvedValue(TEXT);
        const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null });
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
          if (how === '项目已归档') project.status = 'ARCHIVED';
          return { biddingUnits: BIDDERS, awardedSupplier: WINNER };
        });
        if (how === '附件已被删除') made.prisma.attachment.findUnique.mockResolvedValue(null);

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(made.prisma.projectManagementItem.update).not.toHaveBeenCalled();
        expect(made.prisma.systemConfig.findUnique).not.toHaveBeenCalled();
        expect(made.provenanceWrites).toEqual([]);
      });

      it('定标与开标评标各记各的场景：写进开标评标的投标单位不碰定标场景已有的条目', async () => {
        const made = makeService();
        const awardEntry = { provenance: 'verbatim', quote: '中标单位：甲公司', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' };
        made.prisma.systemConfig.findUnique.mockResolvedValue({
          key: 'pmi:ai-provenance:pm-01',
          value: JSON.stringify({ extractedFields: { AWARD_DECISION: { awardedSupplier: awardEntry } } }),
        });
        run(made, { biddingUnits: BIDDERS });

        await upload(made, 'BID_EVALUATION', '评标报告.pdf');

        const { extractedFields } = lastStored(made);
        expect(extractedFields.AWARD_DECISION).toEqual({ awardedSupplier: awardEntry });
        expect(extractedFields.BID_EVALUATION).toEqual({
          biddingUnits: { provenance: 'verbatim', quote: '投标单位：甲公司、乙公司', promptVersion: EXTRACTION_PROMPT_VERSION, model: 'stub-model', at: STORED_AT },
        });
      });

      it('留痕写失败只告警：字段照常写入，上传不报错', async () => {
        const made = makeService();
        made.prisma.systemConfig.create.mockRejectedValue(new Error('db down'));
        run(made, { biddingUnits: BIDDERS });
        const warnings = collectWarnings();

        await expect(upload(made, 'AWARD_DECISION', '定标审批表.pdf')).resolves.toBeDefined();

        expect(made.prisma.projectManagementItem.update).toHaveBeenCalledWith({ where: { id: 'pm-01' }, data: { biddingUnits: '甲公司、乙公司' } });
        expect(warnings.some((w) => w.includes('出处留痕写入失败') && w.includes('db down'))).toBe(true);
      });
    });

    describe('日志', () => {
      it('写进去了才记一行「已写入」，带文件名与写进去的字段', async () => {
        const made = makeService();
        run(made, { biddingUnits: BIDDERS, awardedSupplier: WINNER });
        const logs = collectLogs();

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(logs).toContain('[AWARD_DECISION] 从 定标审批表.pdf 提取投标人、中标人已写入项目基本信息');
        // 都写进去了：不出「没有写入」那一行
        expect(logs.filter((l) => l.includes('没有写入'))).toEqual([]);
      });

      it('模型取到了值、条件写入却挡下 → 另记一行说哪个字段没写入；写进去的那个照记「已写入」', async () => {
        const made = makeService();
        made.documentParser.parse.mockResolvedValue(TEXT);
        const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null });
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
          project.biddingUnits = '人工登记的投标单位';
          return { biddingUnits: BIDDERS, awardedSupplier: WINNER };
        });
        const logs = collectLogs();

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(logs).toContain('[AWARD_DECISION] 从 定标审批表.pdf 提取中标人已写入项目基本信息');
        expect(logs).toContain('[AWARD_DECISION] 投标人取到了值但没有写入（项目 pm-01，文件 定标审批表.pdf；识别期间被人工改过、附件已被删除或项目已不可变更）');
      });

      it('一个字段都没写进去 → 只记「没有写入」那一行，不记「已写入」', async () => {
        const made = makeService();
        made.documentParser.parse.mockResolvedValue(TEXT);
        const project = inMemoryRow(made.prisma, { biddingUnits: null, awardedSupplier: null });
        jest.spyOn(made.aiFieldExtract, 'extractFieldsWithAi').mockImplementation(async () => {
          project.status = 'ARCHIVED';
          return { biddingUnits: BIDDERS, awardedSupplier: WINNER };
        });
        const logs = collectLogs();

        await upload(made, 'AWARD_DECISION', '定标审批表.pdf');

        expect(logs).toContain('[AWARD_DECISION] 投标人、中标人取到了值但没有写入（项目 pm-01，文件 定标审批表.pdf；识别期间被人工改过、附件已被删除或项目已不可变更）');
        expect(logs.some((l) => l.includes('已写入项目基本信息'))).toBe(false);
      });
    });
  });

  // —— 合同校验（2026-12-22 spec 2026-12-22-contract-verify-design §2.3）：合同步骤上传不再自动写入基本信息，
  //    编号/金额/支付履约改由「合同校验」判定通过、经办人确认后写入；供应商名也不再从合同文本回写（校验要拿
  //    项目已存的中标人核对合同乙方）。提取照跑——四字段并入统一提取服务的一次调用（2026-12-29 AI 权威化
  //    #11/#12：供应商名单独走正则、AI 失败回退正则两段都退役），取到的值进日志与出处留痕（候选语义） ——

  /** 收集 Logger.log 的输出（覆盖 beforeEach 的静音桩），断言「只进日志」的两行 */
  function captureLogs(): string[] {
    const logs: string[] = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    return logs;
  }

  /** 本次上传最后写进去的出处留痕载荷（建行与条件更新都算） */
  const lastProvenance = (made: { provenanceWrites: string[] }) =>
    JSON.parse(made.provenanceWrites[made.provenanceWrites.length - 1] ?? 'null') as
      { extractedFields: Record<string, Record<string, Record<string, unknown>>> };

  it('合同正本：四字段一次提齐（正文与字段集原样交给统一提取服务），一律不写库；编号取文件名括号里的正式编号', async () => {
    const made = makeService();
    const { service, prisma, documentParser, aiFieldExtract } = made;
    documentParser.parse.mockResolvedValue(TEXT);
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      contractNumber: { value: 'SCN0CK2026001', provenance: 'verbatim', quote: '登记号：SCN0CK2026001' },
      contractAmount: { value: '123456.78', provenance: 'verbatim', quote: '合同金额（元） 123456.78' },
      paymentPerformance: { value: '预付款 30%\n到货款 60%\n质保金 10%', provenance: 'verbatim' },
      awardedSupplier: { value: '某供应商', provenance: 'verbatim', quote: '乙方：某供应商' },
    });
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null, paymentPerformance: null, awardedSupplier: null });
    const logs = captureLogs();
    const r = await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('购销合同（E202604062）.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledWith(TEXT, CONTRACT_FIELD_SPECS, { context: '合同附件，文件名 购销合同（e202604062）.pdf' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null, paymentPerformance: null, awardedSupplier: null });
    // 回给前端的是库里当时的提取信息（StageExtractedInfo 不含支付履约）——一字未变
    expect(r.extractedInfo).toMatchObject({ contractNumber: null, contractAmount: null, awardedSupplier: null });
    // 编号取文件名括号里的正式编号（归档命名规范，小写恢复大写），不取模型给的登记号样式的值
    expect(logs.some((l) => l.includes('[CONTRACT][AI]') && l.includes('E202604062'))).toBe(true);
    expect(logs.some((l) => l.includes('已提取、待合同校验确认后写入') && l.includes('E202604062') && !l.includes('SCN0CK2026001'))).toBe(true);
  });

  it('合同评审表/审批表（同属合同步骤附件）：上下文注明审批类，支付履约不取，同样不写库', async () => {
    const made = makeService();
    const { service, prisma, documentParser, aiFieldExtract } = made;
    documentParser.parse.mockResolvedValue(TEXT);
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      contractNumber: { value: 'E202604062', provenance: 'verbatim' },
      contractAmount: { value: '1', provenance: 'verbatim' },
      // 审批类文件没有支付履约条款：支付履约不进规格集（不问），桩里多给的键不会被读
      paymentPerformance: { value: '预付款 30%', provenance: 'verbatim' },
      awardedSupplier: { value: null, provenance: 'none' },
    });
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null });
    const logs = captureLogs();
    await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('合同评审表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    // 收到的规格集不含 paymentPerformance（评审表/审批表不问支付履约），文件类别另进上下文
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0][1]).toEqual(CONTRACT_FIELD_SPECS.filter(({ name }) => name !== 'paymentPerformance'));
    expect(extract.mock.calls[0][2]).toEqual({ context: '合同附件，文件名 合同评审表.pdf，审批/评审类文件' });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null });
    // 支付履约 (skip)，也不留它的出处条目
    expect(logs.some((l) => l.includes('paymentPerformance=(skip)'))).toBe(true);
    const scene = lastProvenance(made).extractedFields.CONTRACT;
    expect(Object.keys(scene).sort()).toEqual(['contractAmount', 'contractNumber']);
  });

  it('出处留痕记 CONTRACT 场景：条目带 applied: false（候选/未落值语义），quote/note 是统一提取服务的原始结果', async () => {
    const made = makeService();
    const { service, prisma, documentParser, aiFieldExtract } = made;
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      contractNumber: { value: 'SCN0CK2026001', provenance: 'verbatim', quote: '登记号：SCN0CK2026001' },
      contractAmount: { value: '123456.78', provenance: 'verbatim' },
      paymentPerformance: { value: '预付款 30%', provenance: 'normalized', note: '条款改写为要点' },
      awardedSupplier: { value: '某供应商', provenance: 'verbatim', quote: '乙方：某供应商' },
    });
    inMemoryRow(prisma, { contractNumber: null, contractAmount: null, awardedSupplier: null });
    await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('购销合同.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    const stored = lastProvenance(made);
    expect(Object.keys(stored.extractedFields)).toEqual(['CONTRACT']);
    const scene = stored.extractedFields.CONTRACT;
    expect(Object.keys(scene).sort()).toEqual(['awardedSupplier', 'contractAmount', 'contractNumber', 'paymentPerformance']);
    expect(scene.contractNumber).toMatchObject({ provenance: 'verbatim', quote: '登记号：SCN0CK2026001' });
    expect(scene.awardedSupplier).toMatchObject({ provenance: 'verbatim', quote: '乙方：某供应商' });
    expect(scene.paymentPerformance).toMatchObject({ provenance: 'normalized', note: '条款改写为要点' });
    expect(scene.contractNumber.model).toBe('stub-model');
    for (const entry of Object.values(scene)) expect(entry.applied).toBe(false);
  });

  it('AI 未取到（none）→ 日志全 (skip)，不留出处，不写库', async () => {
    const made = makeService();
    const { service, prisma, documentParser, aiFieldExtract } = made;
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      contractNumber: { value: null, provenance: 'none' },
      contractAmount: { value: null, provenance: 'none' },
      paymentPerformance: { value: null, provenance: 'none' },
      awardedSupplier: { value: null, provenance: 'none' },
    });
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null });
    const logs = captureLogs();
    await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('购销合同.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(logs.some((l) => l.includes('[CONTRACT][AI]')
      && l.includes('contractNumber=(skip)') && l.includes('contractAmount=(skip)')
      && l.includes('paymentPerformance=(skip)') && l.includes('supplier=(skip)'))).toBe(true);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null });
    expect(made.provenanceWrites).toEqual([]);
  });

  it('统一提取服务抛错（契约之外）→ 只告警、不再回退正则：值全 (skip)，不写库、不留出处', async () => {
    const made = makeService();
    const { service, prisma, documentParser, aiFieldExtract } = made;
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockRejectedValue(new Error('llm down'));
    const row = inMemoryRow(prisma, { contractNumber: null, contractAmount: null });
    const logs = captureLogs();
    const warnings: string[] = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
    await service.extractStageAttachmentFields('pm-01', 'CONTRACT', FILE('购销合同.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    expect(warnings.some((w) => w.includes('[CONTRACT][AI] 提取失败') && w.includes('llm down'))).toBe(true);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(row).toEqual({ contractNumber: null, contractAmount: null });
    expect(logs.some((l) => l.includes('已提取、待合同校验确认后写入')
      && l.includes('contractNumber=(skip)') && l.includes('contractAmount=(skip)'))).toBe(true);
    expect(made.provenanceWrites).toEqual([]);
  });

  it('其他阶段的提取写入不受影响（定标审批表仍写投标单位；中标人未取到则不写）', async () => {
    const { service, prisma, documentParser, aiFieldExtract } = makeService();
    documentParser.parse.mockResolvedValue(TEXT);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      biddingUnits: { value: '甲公司、乙公司', provenance: 'verbatim', quote: '投标单位：甲公司、乙公司' },
      awardedSupplier: { value: null, provenance: 'none' },
    });
    inMemoryRow(prisma, { biddingUnits: null, awardedSupplier: null });
    await service.extractStageAttachmentFields('pm-01', 'AWARD_DECISION', FILE('定标审批表.pdf'), { absolutePath: '/tmp/x.pdf', attachmentId: 'att-1' });
    // 只写了投标单位这一回：中标人未取到，没有第二次写入
    expect(prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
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
    const { service, prisma, aiFieldExtract } = makeService();
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract);
    await service.extractTenderFields('pm-01');
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00' });
    expect(sync).toHaveBeenCalledWith('pm-01', '2027-01-01 09:00');
  });

  it('计算期间被人工改过的开标时间不写，联动也不做', async () => {
    const { service, prisma, aiFieldExtract } = makeService();
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract, () => { row.bidOpeningTime = '人工确认的时间'; });
    await service.extractTenderFields('pm-01');
    expect(row).toMatchObject({ projectOverview: '机器概况', bidOpeningTime: '人工确认的时间' });
    expect(sync).not.toHaveBeenCalled();
  });

  // —— 以下是简报之外补的用例：落库条件里另一半（dryRun 不落库），以及条件写入带来的项目状态闸 ——

  it('dryRun（变更弹窗预填）→ 只返回提取值，不落库、不联动、不留出处', async () => {
    const { service, prisma, aiFieldExtract, provenanceWrites } = makeService();
    inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract);
    const r = await service.extractTenderFields('pm-01', undefined, true);
    // cb48b44b3 起工期要求/报名方式也走 AI 提取（未命中为 null）——期望随提取面同步
    expect(r).toEqual({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00', registrationMethod: null, scheduleRequirements: null });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(provenanceWrites).toEqual([]);
  });

  it('识别期间项目已归档 → 一步都不写，也不联动', async () => {
    const { service, prisma, aiFieldExtract } = makeService();
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });
    const sync = armTenderExtract(service, aiFieldExtract, () => { row.status = 'ARCHIVED'; });
    await service.extractTenderFields('pm-01');
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  // —— 2026-12-29 AI 权威化 #8–#10：「AI 提取」按钮路径同样恒走统一提取服务 ——

  it('AI 未取到 → 字段回 null，不落库、不联动、不留出处（同步/重试按钮的空值语义）', async () => {
    const { service, prisma, aiFieldExtract, provenanceWrites } = makeService();
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      projectOverview: { value: null, provenance: 'none' },
      bidOpeningTime: { value: null, provenance: 'none' },
    });
    const sync = jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
    inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

    const r = await service.extractTenderFields('pm-01');

    expect(r).toEqual({ projectOverview: null, bidOpeningTime: null, registrationMethod: null, scheduleRequirements: null });
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(provenanceWrites).toEqual([]);
  });

  it('点名单字段（field=bidOpeningTime）→ 只提这一个字段，上下文带采购方式', async () => {
    const { service, prisma, aiFieldExtract } = makeService();
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      bidOpeningTime: { value: '2027-01-01 09:00', provenance: 'verbatim', quote: '开启时间：2027-01-01 09:00' },
    });
    jest.spyOn(internals(service), 'aiNormalizeBidOpeningTime').mockImplementation(async (t) => t);
    const sync = jest.spyOn(internals(service), 'syncBidProjectOpeningFromPmi').mockResolvedValue(undefined);
    const row = inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

    const r = await service.extractTenderFields('pm-01', 'bidOpeningTime');

    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0][1].map((s: { name: string }) => s.name)).toEqual(['bidOpeningTime']);
    expect(extract).toHaveBeenCalledWith(TEXT, expect.any(Array), { context: '采购方式 直接采购' });
    expect(r).toEqual({ bidOpeningTime: '2027-01-01 09:00' });
    expect(row.bidOpeningTime).toBe('2027-01-01 09:00');
    expect(sync).toHaveBeenCalledWith('pm-01', '2027-01-01 09:00');
  });

  it('写进去了才留出处：落 TENDER_DOCUMENT 场景，条目是统一提取服务的原始结果', async () => {
    const made = makeService();
    const { service, prisma } = made;
    armTenderExtract(service, made.aiFieldExtract);
    inMemoryRow(prisma, { projectOverview: null, bidOpeningTime: null });

    await service.extractTenderFields('pm-01');

    expect(made.provenanceWrites).toHaveLength(1);
    const scene = JSON.parse(made.provenanceWrites[0]).extractedFields.TENDER_DOCUMENT;
    expect(Object.keys(scene).sort()).toEqual(['bidOpeningTime', 'projectOverview']);
    expect(scene.bidOpeningTime).toMatchObject({ provenance: 'verbatim', quote: '开启时间：2027-01-01 09:00' });
  });
});
